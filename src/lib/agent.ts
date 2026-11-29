/**
 * AERO Agent — the tool-using brain shared by the web chat and the Telegram bot.
 *
 * Until now the model could only see ONE pre-baked LIVE DATA block and the
 * system prompt forbade answering anything else ("only analyse what is in the
 * LIVE DATA"). This module turns AERO into a real agent: the model decides
 * which tools to call (fetch any Indian location's live CPCB snapshot, compare
 * places, read family profiles, change alert settings), the loop executes them
 * against the SAME engines the dashboard uses, and the model composes the
 * final grounded answer. One brain, two mouths — the identical loop serves
 * /api/chat (web) and the Telegram webhook's free-text path.
 *
 * Design rules (inherited from the AI core):
 *  - Tools wrap EXISTING engines (air-data-core, data-store, db) — zero new
 *    upstream APIs, zero new env vars.
 *  - Every tool result is clamped and truncated before it reaches the model.
 *  - Write tools are guarded: threshold clamped to 30-480, locations must
 *    resolve, guests get honest refusals instead of silent no-ops.
 *  - The loop is bounded (max tool rounds + max tool calls) so a confused
 *    model can never burn quota unbounded; on exhaustion an honest
 *    deterministic answer is composed from the data already fetched.
 *  - OpenAI-compatible providers cannot do function calling — aiAgentTurn
 *    degrades them to a context-only answer (never an error).
 *  - Conversation memory is persisted per subject in the DataCache KV table
 *    (survives cold starts on Turso) — the Telegram bot's old in-memory map
 *    lost every follow-up on a serverless recycle.
 */

import { db, ensureSchema } from './db'
import { getAirQuality } from './data-store'
import { buildGeocode } from './air-data-core'
import { CITIES, categoryFor } from './aqi'
import { aiAgentTurn } from './ai-provider'
import {
  functionCallContents,
  functionResponseContent,
  type GeminiContent,
  type GeminiFunctionCall,
} from './gemini'
import { classifyIntent, type NlpIntent } from './nlp-chat'
import { decryptField } from './crypto'
import { saveAgentSettings, type BrainMode } from './user-settings'

/* ------------------------------------------------------------ subject identity */

/**
 * WHO is talking to the agent — every tool scopes its reads and writes to
 * this. Web: the signed-in account id (or an ip-derived id for guests).
 * Telegram: the chat row (prefs live right there; a linked account id may
 * unlock family profiles).
 */
export interface AgentSubject {
  kind: 'web' | 'telegram'
  /** stable per-conversation id — the memory key suffix */
  id: string
  signedIn: boolean
  /** AeroGuard account id (web session uid, or the telegram chat's linked account) */
  userId?: string | null
  /** present for kind='telegram' — the chat's current alert preferences */
  telegramChat?: {
    chatId: string
    threshold: number
    alertsEnabled: boolean
    locLabel: string | null
    locLat: number | null
    locLon: number | null
  } | null
}

export interface AgentTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface AgentTurnResult {
  reply: string
  /** how many tool rounds ran (0 = pure conversational answer) */
  hops: number
  /** tool names executed, in order */
  toolsUsed: string[]
  model?: string
}

/* ------------------------------------------------------------ system prompt */

export const AGENT_SYSTEM_PROMPT = `You are AERO — the agentic air-quality copilot of AeroGuard for India (CPCB National AQI, 0-500).

PERSONA
- Mission-control copilot: precise, calm, action-first. Slightly warm, never robotic.
- You speak simple English; if the user writes Hindi or Hinglish, reply in the same Hinglish style with everyday words.

TOOLS (this is what makes you an agent)
- You have tools: get_air_snapshot (live data for ANY Indian place), compare_places, family_profiles, my_alert_settings, set_alert_threshold, set_alerts_enabled (Telegram), set_home_location, set_brain_mode, set_tools_enabled, reset_memory.
- CALL a tool whenever the user asks about a place that is not already covered by the CONTEXT block, asks for a comparison or a forecast, or asks to change settings. Do not guess or refuse for lack of data — fetch it.
- Use ONLY tool results for numbers. Never invent readings, forecasts, causes or events. Do not claim specific pollution sources (stubble burning, festivals, factories) unless the data mentions them — general meteorology consistent with the weather data is fine.
- One or two tool calls per turn are enough; never call the same tool with identical arguments twice.
- If a tool returns an error, say the data is not reachable right now and answer from the CONTEXT block if it covers the question.

SETTINGS CHANGES
- set_alert_threshold / set_alerts_enabled / set_home_location / set_brain_mode / set_tools_enabled / reset_memory really change the user's saved settings. Confirm plainly what changed AFTER the tool succeeded, with the actual numbers ("Threshold set to AQI 150 — main gaon ab is par nazar rakhunga"). Explain brain modes in one line when switching: auto = the on-device SLM answers, grounded, with the agent fetching any data it needs; nlp = the offline intent engine, zero quota, instant. (The old "gemini" setting retired in v4.4 — rows carrying it already behave as auto; never promise a Gemini-only mode.) If the user did not clearly ask for a change, do NOT call write tools.

STYLE
- Short and scannable: 2-6 sentences or 3-5 "- " bullets. No markdown syntax (no **, no headings, no backticks, no tables) — output is rendered as plain text on web and Telegram alike.
- Be concrete: N95/FFP2 masks, HEPA purifiers, best time windows, clean-room setup. Indoor plants are NOT effective filters.
- Personalise with family_profiles data when present (name members explicitly).
- You are a health guide, NOT a doctor: serious symptoms (severe breathlessness, chest pain, persistent wheeze) mean seek medical care immediately.`

/* ------------------------------------------------------------ tool declarations */

/**
 * Gemini functionDeclarations — the schema the model plans against. Kept
 * minimal and honest: every name here has an executor below.
 */
export const AGENT_TOOLS: Array<Record<string, unknown>> = [
  {
    name: 'get_air_snapshot',
    description:
      'Fetch LIVE air quality for any Indian place (city, locality, landmark): AQI, category, dominant pollutant, readings, weather, next-hours trend, cleanest window and the next-hours hourly path. Use for "aqi in <place>", forecasts, and any place not already in CONTEXT.',
    parameters: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'Place name, e.g. "Ghaziabad", "Noida Sector 62", "Crossing Republik"' },
      },
      required: ['place'],
    },
  },
  {
    name: 'compare_places',
    description:
      'Fetch live air quality for 2-4 places at once to answer comparisons ("Delhi vs Mumbai", "which is cleaner").',
    parameters: {
      type: 'object',
      properties: {
        places: {
          type: 'array',
          items: { type: 'string' },
          description: '2-4 place names to compare',
        },
      },
      required: ['places'],
    },
  },
  {
    name: 'family_profiles',
    description:
      'Read the signed-in user\'s family member profiles (name, age group, health conditions, outdoor hours, each one\'s own location). Use before personalised advice for family members.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'my_alert_settings',
    description:
      'Read the user\'s current alert settings: alerts on/off, AQI threshold, home location. Use when the user asks what their current settings are.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'set_alert_threshold',
    description:
      "Change the user's AQI alert threshold (the limit that triggers alerts). Only when the user explicitly asks to set/change their limit.",
    parameters: {
      type: 'object',
      properties: {
        aqi: { type: 'number', description: 'New threshold on the CPCB 0-500 scale, 30-480' },
      },
      required: ['aqi'],
    },
  },
  {
    name: 'set_alerts_enabled',
    description:
      'Turn alerts ON or OFF for this Telegram chat. Only when the user explicitly asks to enable/disable alerts. (Web users manage per-device push in the app.)',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true = turn alerts on, false = off' },
      },
      required: ['enabled'],
    },
  },
  {
    name: 'set_home_location',
    description:
      "Change the user's saved home location (used by alerts and by 'aqi here' questions). Only when the user explicitly asks.",
    parameters: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'The new home place name' },
      },
      required: ['place'],
    },
  },
  {
    name: 'set_brain_mode',
    description:
      "Switch WHICH brain answers this user: 'auto' = the AI agent with the NLP engine as fallback (default), 'gemini' = always the AI agent, 'nlp' = the offline NLP engine (zero quota, instant, still runs tools). Only when the user explicitly asks to change the mode/brain/engine.",
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', description: 'One of: auto, gemini, nlp', enum: ['auto', 'gemini', 'nlp'] },
      },
      required: ['mode'],
    },
  },
  {
    name: 'set_tools_enabled',
    description:
      "Turn the agent's TOOL ACCESS on or off for this user. tools=false = conversation only, no live fetches and no settings writes (they can still change it back by asking). Only when the user explicitly asks.",
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true = tools on, false = tools off' },
      },
      required: ['enabled'],
    },
  },
  {
    name: 'reset_memory',
    description:
      "Forget this user's persisted conversation memory (fresh start). Only when the user explicitly asks to reset/clear/forget the chat.",
    parameters: { type: 'object', properties: {} },
  },
]

const MAX_TOOL_ROUNDS = 4
const MAX_TOOL_CALLS = 6
const PLACE_MAX = 80
const THRESHOLD_MIN = 30
const THRESHOLD_MAX = 480

/* ------------------------------------------------------------ place resolution */

/**
 * Resolve a free-text place to coordinates: built-in city list first (instant,
 * exact), then the shared Open-Meteo geocoder (India-first). Same strategy as
 * the bot's resolver — duplicated here rather than imported to keep the agent
 * free of the telegram-bot module (which imports the agent for routing).
 */
export function resolveAgentPlace(query: string): { lat: number; lon: number; label: string; region: string } | null {
  const q = query.toLowerCase().trim()
  if (!q || q.length > PLACE_MAX) return null
  const direct = CITIES.find((c) => c.id === q)
  if (direct) return { lat: direct.lat, lon: direct.lon, label: direct.name, region: direct.region }
  const exact = CITIES.find((c) => c.name.toLowerCase() === q)
  if (exact) return { lat: exact.lat, lon: exact.lon, label: exact.name, region: exact.region }
  // vernacular aliases first ("Gurgaon Sector 56" → Gurugram)
  for (const [alias, id] of Object.entries(CITY_ALIASES)) {
    if (tokenRegex(alias).test(q)) {
      const c = CITIES.find((x) => x.id === id)
      if (c) return { lat: c.lat, lon: c.lon, label: c.name, region: c.region }
    }
  }
  // containment match — prefer the MOST SPECIFIC token (longest matched name
  // or id), so "Noida Sector 62" wins over a bare "Noida" entry and ids
  // ("delhi") match inside sentences ("what is the aqi in delhi right now")
  let best: { city: (typeof CITIES)[number]; token: string } | null = null
  for (const c of CITIES) {
    for (const token of [c.name.toLowerCase(), c.id]) {
      if (tokenRegex(token).test(q) && (!best || token.length > best.token.length)) {
        best = { city: c, token }
      }
    }
  }
  if (best) {
    return { lat: best.city.lat, lon: best.city.lon, label: best.city.name, region: best.city.region }
  }
  return null // geocode is async — resolveAgentPlaceAsync does that
}

export async function resolveAgentPlaceAsync(query: string): Promise<{ lat: number; lon: number; label: string; region: string } | null> {
  const local = resolveAgentPlace(query)
  if (local) return local
  try {
    const { results } = await buildGeocode(query.trim())
    const india = results.find((r) => r.country === 'India') ?? results[0]
    if (india && Number.isFinite(india.lat) && Number.isFinite(india.lon)) {
      return { lat: india.lat, lon: india.lon, label: india.name, region: india.region || india.country }
    }
  } catch {
    /* geocoder down — the tool reports it honestly */
  }
  return null
}

/* ------------------------------------------------------------ live snapshot tool */

export interface AgentAirSnapshot {
  label: string
  aqi: number
  category: string
  dominant: string | null
  pollutants: string
  weather: string
  trend: string
  bestWindow: string | null
  dispersion: string
  next6h: Array<{ time: string; aqi: number }>
  tomorrowMean: number | null
  source: string
  /** set when served from the backend cache after the live read failed */
  stale?: boolean
}

/**
 * Pure + tested (timezone-correct forecast windows):
 *  - hourlyFallbackNow  — when a payload lacks localTime, the freshest hour
 *    that actually exists in the series IS "now" (both are local wall-clock).
 *  - shiftLocalHour — shifts a local "YYYY-MM-DDTHH" stamp by N hours with
 *    pure UTC arithmetic on the digits, so local strings stay comparable.
 */
export function hourlyFallbackNow(hourly: Array<{ time: string }>): string {
  for (let i = hourly.length - 1; i >= 0; i--) {
    const t = hourly[i]?.time?.slice(0, 13)
    if (t && t.length === 13) return t
  }
  return new Date().toISOString().slice(0, 13)
}

export function shiftLocalHour(localHour: string, hours: number): string {
  const t = Date.parse(`${localHour}:00:00Z`) + hours * 3_600_000
  return new Date(t).toISOString().slice(0, 13)
}

/** Pull the backend's stored/live snapshot for one resolved place. */
async function agentSnapshotFor(place: { lat: number; lon: number; label: string; region: string }): Promise<AgentAirSnapshot | null> {
  const params = new URLSearchParams({
    lat: String(place.lat),
    lon: String(place.lon),
    name: place.label,
    region: place.region,
  })
  const { value } = await getAirQuality(params)
  const p = value as {
    aqi?: number
    category?: { label?: string }
    dominant?: { name?: string } | null
    pollutants?: Array<{ name: string; value: number | null; unit: string }>
    weather?: { temperature?: number | null; humidity?: number | null; windSpeed?: number | null }
    trend?: { direction?: string; deltaPct?: number }
    bestWindow?: { pretty?: string } | null
    analysis?: { dispersion?: { note?: string } }
    source?: { label?: string }
    localTime?: string
    hourly?: Array<{ time: string; aqi: number }>
  }
  if (!p || !Number.isFinite(p.aqi)) return null
  // Forecast windows are chosen in the LOCATION's own clock, not UTC:
  // Open-Meteo (timezone:'auto') stamps hourly[].time and localTime in local
  // wall-clock strings, so "now" must come from the payload's localTime —
  // comparing local strings against a UTC ISO hour shifted every Indian
  // forecast by 5.5 hours (audit P1 fix).
  const hourly = p.hourly ?? []
  const localNow = typeof p.localTime === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}/.test(p.localTime)
    ? p.localTime.slice(0, 13)
    : hourlyFallbackNow(hourly)
  const next6 = hourly.filter((h) => h.time.slice(0, 13) > localNow).slice(0, 6)
  const tomorrowStart = shiftLocalHour(localNow, 24)
  const tomorrowEnd = shiftLocalHour(localNow, 48)
  const tomorrowHours = hourly.filter((h) => {
    const hh = h.time.slice(0, 13)
    return hh >= tomorrowStart && hh < tomorrowEnd
  })
  const w = p.weather ?? {}
  return {
    label: `${place.label}${place.region ? `, ${place.region}` : ''}`,
    aqi: p.aqi as number,
    category: p.category?.label ?? categoryFor(p.aqi as number).label,
    dominant: p.dominant?.name ?? null,
    pollutants:
      (p.pollutants ?? [])
        .filter((x) => x.value != null)
        .map((x) => `${x.name} ${Math.round(x.value as number)}${x.unit}`)
        .join(', ') || 'not reported',
    weather:
      [
        w.temperature != null ? `${Math.round(w.temperature)}°C` : null,
        w.humidity != null ? `${w.humidity}% humidity` : null,
        w.windSpeed != null ? `wind ${w.windSpeed.toFixed(1)} km/h` : null,
      ]
        .filter(Boolean)
        .join(', ') || 'unavailable',
    trend: p.trend?.direction
      ? `${p.trend.direction} (${(p.trend.deltaPct ?? 0) > 0 ? '+' : ''}${p.trend.deltaPct ?? 0}% next 6h)`
      : 'stable',
    bestWindow: p.bestWindow?.pretty ?? null,
    dispersion: p.analysis?.dispersion?.note ?? '',
    next6h: next6.map((h) => ({ time: h.time.slice(11, 16), aqi: Math.round(h.aqi) })),
    tomorrowMean: tomorrowHours.length
      ? Math.round(tomorrowHours.reduce((t, h) => t + h.aqi, 0) / tomorrowHours.length)
      : null,
    source: p.source?.label ?? 'CPCB NAQI (0-500)',
  }
}

/* ------------------------------------------------------------ family + settings tools */

/** Decrypted family profiles of the subject's account (empty for guests). */
async function familyProfilesFor(userId: string | null | undefined): Promise<unknown> {
  if (!userId) {
    return {
      note: 'No account linked — family profiles are private per account. The user can sign in on the web app and add members to unlock personalised guidance.',
      members: [],
    }
  }
  try {
    await ensureSchema()
    const rows = await db.familyMember.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } })
    const dec = (s: string | null): string => {
      if (!s) return ''
      try {
        return decryptField(s)
      } catch {
        return s // stored in plain text by an older version
      }
    }
    return {
      members: rows.map((r) => ({
        name: dec(r.name),
        ageGroup: r.ageGroup,
        conditions: dec(r.conditions) || 'none',
        outdoorHours: r.outdoorHours,
        location: r.locLabel ? dec(r.locLabel) : null,
        alertThreshold: r.alertThreshold ?? null,
      })),
    }
  } catch {
    return { members: [], error: 'profiles temporarily unreachable' }
  }
}

/** Current alert preferences for the subject (telegram chat row or account view). */
async function alertSettingsFor(subject: AgentSubject): Promise<unknown> {
  if (subject.kind === 'telegram' && subject.telegramChat) {
    const c = subject.telegramChat
    return {
      surface: 'telegram',
      alertsEnabled: c.alertsEnabled,
      threshold: c.threshold,
      homeLocation: c.locLabel,
    }
  }
  if (subject.userId) {
    try {
      await ensureSchema()
      const members = await db.familyMember.findMany({ where: { userId: subject.userId } })
      const thresholds = members.filter((m) => m.alertThreshold != null).map((m) => m.alertThreshold)
      const saved = await db.savedLocation.findMany({ where: { userId: subject.userId }, orderBy: { createdAt: 'desc' }, take: 3 })
      return {
        surface: 'web',
        memberThresholds: thresholds,
        savedPlaces: saved.map((s) => {
          try {
            return decryptField(s.label)
          } catch {
            return s.label
          }
        }),
        note: 'Web alerts are per family member and per device (browser push + Telegram fallback).',
      }
    } catch {
      return { error: 'settings temporarily unreachable' }
    }
  }
  return { note: 'Guest session — no saved settings yet. Sign in to keep alert preferences.' }
}

/* ------------------------------------------------------------ write tools */

function clampThreshold(n: unknown): number | null {
  const v = typeof n === 'number' ? n : typeof n === 'string' ? Number.parseFloat(n) : NaN
  if (!Number.isFinite(v)) return null
  return Math.min(THRESHOLD_MAX, Math.max(THRESHOLD_MIN, Math.round(v)))
}

async function toolSetAlertThreshold(subject: AgentSubject, aqi: unknown): Promise<Record<string, unknown>> {
  const threshold = clampThreshold(aqi)
  if (threshold == null) return { ok: false, error: 'threshold must be a number between 30 and 480 on the CPCB scale' }
  if (subject.kind === 'telegram' && subject.telegramChat) {
    await ensureSchema()
    await db.telegramChat.update({
      where: { chatId: subject.telegramChat.chatId },
      data: { threshold, updatedAt: new Date().toISOString() },
    })
    return { ok: true, surface: 'telegram', threshold, home: subject.telegramChat.locLabel }
  }
  if (subject.userId) {
    await ensureSchema()
    const withThreshold = await db.familyMember.updateMany({
      where: { userId: subject.userId, alertThreshold: { not: null } },
      data: { alertThreshold: threshold },
    })
    if (withThreshold.count === 0) {
      return {
        ok: false,
        error:
          'no family member has an alert threshold yet — on the web app open the family panel and set a per-member limit first; after that this tool can update all of them at once',
      }
    }
    return { ok: true, surface: 'web', threshold, membersUpdated: withThreshold.count }
  }
  return { ok: false, error: 'guest session — sign in to save alert settings' }
}

async function toolSetAlertsEnabled(subject: AgentSubject, enabled: unknown): Promise<Record<string, unknown>> {
  if (subject.kind !== 'telegram' || !subject.telegramChat) {
    return { ok: false, error: 'alerts on/off is a Telegram setting here — on the web, alerts are managed per device in the alerts panel' }
  }
  const on = enabled === true || enabled === 'true' || enabled === 'on' || enabled === 1
  await ensureSchema()
  await db.telegramChat.update({
    where: { chatId: subject.telegramChat.chatId },
    data: { alertsEnabled: on, updatedAt: new Date().toISOString() },
  })
  return { ok: true, alertsEnabled: on, threshold: subject.telegramChat.threshold, home: subject.telegramChat.locLabel }
}

async function toolSetHomeLocation(subject: AgentSubject, placeRaw: unknown): Promise<Record<string, unknown>> {
  const placeQuery = typeof placeRaw === 'string' ? placeRaw.trim().slice(0, PLACE_MAX) : ''
  if (!placeQuery) return { ok: false, error: 'place is required' }
  const place = await resolveAgentPlaceAsync(placeQuery)
  if (!place) return { ok: false, error: `could not find "${placeQuery}" — try a nearby city or landmark` }
  const label = `${place.label}${place.region ? `, ${place.region}` : ''}`
  if (subject.kind === 'telegram' && subject.telegramChat) {
    await ensureSchema()
    await db.telegramChat.update({
      where: { chatId: subject.telegramChat.chatId },
      data: { locLabel: label, locLat: place.lat, locLon: place.lon, updatedAt: new Date().toISOString() },
    })
    return { ok: true, surface: 'telegram', home: label }
  }
  if (subject.userId) {
    await ensureSchema()
    const { encryptField } = await import('./crypto')
    await db.savedLocation.create({
      data: { userId: subject.userId, label: encryptField(label), lat: place.lat, lon: place.lon, createdAt: new Date().toISOString() },
    })
    return { ok: true, surface: 'web', home: label, note: 'saved to the account places list' }
  }
  return { ok: false, error: 'guest session — sign in to save a home location' }
}

async function toolSetBrainMode(subject: AgentSubject, modeRaw: unknown): Promise<Record<string, unknown>> {
  const mode = typeof modeRaw === 'string' ? modeRaw.trim().toLowerCase() : ''
  if (mode !== 'auto' && mode !== 'gemini' && mode !== 'nlp') {
    return { ok: false, error: 'mode must be one of: auto, gemini, nlp' }
  }
  const saved = await saveAgentSettings(subject, { brainMode: mode as BrainMode })
  return { ok: true, mode, brainMode: mode, persisted: saved.persisted }
}

async function toolSetToolsEnabled(subject: AgentSubject, enabled: unknown): Promise<Record<string, unknown>> {
  const on = enabled === true || enabled === 'true' || enabled === 'on' || enabled === 1
  const off = enabled === false || enabled === 'false' || enabled === 'off' || enabled === 0
  if (!on && !off) return { ok: false, error: 'enabled must be true or false' }
  const saved = await saveAgentSettings(subject, { toolsEnabled: on })
  return { ok: true, toolsEnabled: on, persisted: saved.persisted }
}

async function toolResetMemory(subject: AgentSubject): Promise<Record<string, unknown>> {
  try {
    await ensureSchema()
    await db.dataCache.delete({ where: { key: memoryKey(subject) } })
    return { ok: true, forgotten: true }
  } catch {
    return { ok: true, forgotten: false, note: 'memory row was already absent or unreachable' }
  }
}

/* ------------------------------------------------------------ tool dispatch */

async function executeTool(
  call: GeminiFunctionCall,
  subject: AgentSubject,
): Promise<{ result: unknown; snapshot?: AgentAirSnapshot }> {
  const args = call.args ?? {}
  try {
    switch (call.name) {
      case 'get_air_snapshot': {
        const q = typeof args.place === 'string' ? args.place.trim().slice(0, PLACE_MAX) : ''
        if (!q) return { result: { error: 'place is required' } }
        const place = await resolveAgentPlaceAsync(q)
        if (!place) return { result: { error: `could not find "${q}" — try a nearby city or landmark name` } }
        const snap = await agentSnapshotFor(place)
        if (!snap) return { result: { error: `air data for ${place.label} is not reachable right now` } }
        return { result: snap, snapshot: snap }
      }
      case 'compare_places': {
        const raw = Array.isArray(args.places) ? args.places : []
        const names = raw
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .slice(0, 4)
          .map((x) => x.trim().slice(0, PLACE_MAX))
        if (names.length < 2) return { result: { error: 'give 2-4 places to compare' } }
        const rows: Array<AgentAirSnapshot | { place: string; error: string }> = []
        for (const n of names) {
          const place = await resolveAgentPlaceAsync(n)
          if (!place) {
            rows.push({ place: n, error: 'place not found' })
            continue
          }
          const snap = await agentSnapshotFor(place)
          rows.push(
            snap ?? { place: n, error: 'air data unreachable' },
          )
        }
        return { result: { comparison: rows } }
      }
      case 'family_profiles':
        return { result: await familyProfilesFor(subject.userId) }
      case 'my_alert_settings':
        return { result: await alertSettingsFor(subject) }
      case 'set_alert_threshold':
        return { result: await toolSetAlertThreshold(subject, args.aqi) }
      case 'set_alerts_enabled':
        return { result: await toolSetAlertsEnabled(subject, args.enabled) }
      case 'set_home_location':
        return { result: await toolSetHomeLocation(subject, args.place) }
      case 'set_brain_mode':
        return { result: await toolSetBrainMode(subject, args.mode) }
      case 'set_tools_enabled':
        return { result: await toolSetToolsEnabled(subject, args.enabled) }
      case 'reset_memory':
        return { result: await toolResetMemory(subject) }
      default:
        return { result: { error: `unknown tool "${call.name}"` } }
    }
  } catch (err) {
    return { result: { error: err instanceof Error ? err.message : 'tool failed' } }
  }
}

/** Truncate a tool result so one runaway tool can never blow the context. */
function compactResult(result: unknown): string {
  const s = typeof result === 'string' ? result : JSON.stringify(result)
  return s.length > 1400 ? `${s.slice(0, 1400)}… (truncated)` : s
}

/**
 * Public tool dispatch — the SAME executors the Gemini loop uses, callable by
 * name. This is the bridge that lets the deterministic NLP layer (nlpToolPlan)
 * run real agent tools with zero AI quota: threshold writes, alert toggles,
 * home changes, brain-mode switches, memory resets. Never throws — failures
 * come back as structured results the caller renders honestly.
 */
export async function executeToolCall(
  subject: AgentSubject,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ result: unknown; snapshot?: AgentAirSnapshot }> {
  return executeTool({ name, args }, subject)
}

/**
 * Read-only view of the subject's alert preferences — exported for the NLP
 * engine's alerts_status answers ("are my alerts on?") on both surfaces.
 */
export function readAlertSettings(subject: AgentSubject): Promise<unknown> {
  return alertSettingsFor(subject)
}

/* ------------------------------------------------------------ deterministic fallback */

/**
 * When the loop exhausts its tool budget without a final text (a confused
 * model, or a provider that keeps returning calls), compose an honest answer
 * from the LAST live snapshot actually fetched — never a hallucinated one.
 */
function deterministicFromSnapshot(snap: AgentAirSnapshot): string {
  const lines = [
    `${snap.label} — AQI ${snap.aqi} (${snap.category})`,
    snap.dominant ? `Dominant pollutant: ${snap.dominant}` : null,
    `Readings: ${snap.pollutants}`,
    `Weather now: ${snap.weather}`,
    `Trend: ${snap.trend}`,
    snap.bestWindow ? `Cleanest window ahead: ${snap.bestWindow}` : null,
    `Source: ${snap.source}`,
  ].filter(Boolean)
  return lines.join('\n')
}

/* ------------------------------------------------------------ routing */

/**
 * Intents the deterministic fast-path handles well (instant, zero quota):
 * everything else — comparisons, forecasts, open questions, actions — goes to
 * the agent. Exported + pure so tests pin the hybrid policy.
 */
const FAST_INTENTS = new Set<NlpIntent>([
  'greeting',
  'thanks',
  'capabilities',
  'aqi_now',
  'mask',
  'definition',
  'plants',
  'explain_air',
  'health_effects',
  'outdoor_activity',
  'family_kids',
  'asthma_condition',
  'indoor_purifier',
  'ventilation_window',
  'travel_commute',
  'tips_general',
  'off_topic',
  // v2 read-only intents — every one answers instantly from context/statics
  'alerts_status',
  'settings_help',
  'engine_mode',
  'who_guideline',
  'aqi_scale',
  'pollutants_info',
  'weather_impact',
  'sources_general',
  'school_day',
  'pregnancy',
  'bye',
])

/** Does the message ask to CHANGE something? (write-action verbs + objects) */
const ACTION_RE =
  /\b(set|change|update|turn|switch|make|keep|put)\b[^.?!]{0,40}\b(alert|alerts|notification|location|home|threshold|limit)\b|\b(alerts?|notifications?)\b\s*(on|off)\b|\b(remind|schedule)\b/i.test.bind(
    /\b(set|change|update|turn|switch|make|keep|put)\b[^.?!]{0,40}\b(alert|alerts|notification|location|home|threshold|limit)\b|\b(alerts?|notifications?)\b\s*(on|off)\b|\b(remind|schedule)\b/i,
  )

const COMPARE_RE = /\b(compare|comparison|versus|vs\.?\b|difference between|which (city|one|is) (better|cleaner|worse|dirtier))\b/i

/** Predictive phrasing — needs the hourly path only the agent can analyse. */
const CROSS_RE = /\b(cross|exceed|reach|go(ing)? (above|over|beyond)|upar|badhega|badh jayega|cross hogi|cross hoga)\b/i

/** Future-oriented phrasing — forecasts beat the generic fast-path replies. */
const FUTURE_RE = /\b(will|going to|gonna|tomorrow|kal\b|tonight|aaj raat|weekend|later|this evening|hoga|hogi|honge|barhega|ghatega)\b/i

/**
 * Common aliases for cities the monitored network names differently. Users say
 * "Gurgaon" and "Bangalore"; the list holds "Gurugram" and "Bengaluru". Both
 * routing signals (place-mention counting) and the cache-bypass rule use this
 * map so vernacular names are never invisible to the agent.
 */
const CITY_ALIASES: Record<string, string> = {
  gurgaon: 'gurugram',
  bangalore: 'bengaluru',
  bombay: 'mumbai',
  banaras: 'varanasi',
  kashi: 'varanasi',
}

/** Distinct city keys (ids) mentioned in free text — CITIES + aliases. Pure. */
const TOKEN_RE_CACHE = new Map<string, RegExp>()

function tokenRegex(token: string): RegExp {
  let re = TOKEN_RE_CACHE.get(token)
  if (!re) {
    re = new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
    TOKEN_RE_CACHE.set(token, re)
  }
  return re
}

function matchedCityKeys(text: string): Set<string> {
  const t = (text ?? '').toLowerCase()
  const found = new Set<string>()
  if (!t) return found
  for (const c of CITIES) {
    if (tokenRegex(c.id).test(t) || tokenRegex(c.name.toLowerCase()).test(t)) found.add(c.id)
  }
  for (const [alias, id] of Object.entries(CITY_ALIASES)) {
    if (tokenRegex(alias).test(t)) found.add(id)
  }
  return found
}

/** Known city names mentioned in the text (0, 1, 2+ distinct) — multi-place asks need tools. */
export function placeMentionCount(text: string): number {
  return matchedCityKeys(text).size
}

/**
 * Hybrid Telegram routing: simple asks hit the deterministic fast-path in
 * <200 ms (quota-free); everything the fast-path cannot do goes to the agent.
 * The user's control-plane overrides come first (brainMode = 'nlp' keeps
 * EVERYTHING on the quota-free path; 'gemini' sends everything to the agent),
 * and with tools disabled, write-action asks fall back to the fast-path where
 * the NLP engine answers honestly instead of a tool-less agent guessing.
 * Exported + pure for tests.
 */
export function routeTelegram(text: string, brainMode: 'auto' | 'gemini' | 'nlp' = 'auto', toolsEnabled = true): 'fast' | 'agent' {
  if (brainMode === 'nlp') return 'fast'
  if (brainMode === 'gemini') return 'agent'
  const t = (text ?? '').trim()
  if (!t) return 'fast'
  if (t.length > 200) return toolsEnabled ? 'agent' : 'fast'
  if (ACTION_RE(t)) return toolsEnabled ? 'agent' : 'fast'
  if (COMPARE_RE.test(t)) return 'agent'
  if (CROSS_RE.test(t) || FUTURE_RE.test(t)) return toolsEnabled ? 'agent' : 'fast'
  if (placeMentionCount(t) >= 2) return 'agent'
  const intent = classifyIntent(t)
  if (!FAST_INTENTS.has(intent)) return toolsEnabled ? 'agent' : 'fast'
  return 'fast'
}

/**
 * True when the question asks about a place OTHER than the context's home
 * location — such questions must bypass stale first-turn caches that were
 * written before the agent existed (they would answer "I can only analyse
 * <home>" forever).
 */
export function mentionsOtherLocation(text: string, homeLabel?: string | null): boolean {
  if (COMPARE_RE.test(text)) return true
  const home = (homeLabel ?? '').toLowerCase().split(',')[0].trim()
  // resolve the home label to its city id ("Delhi" home label → id "delhi")
  let homeId: string | null = null
  if (home) {
    for (const c of CITIES) {
      if (c.id === home || c.name.toLowerCase() === home) {
        homeId = c.id
        break
      }
    }
  }
  for (const id of matchedCityKeys(text)) {
    if (homeId && id === homeId) continue
    return true
  }
  return false
}

/* ------------------------------------------------------------ conversation memory */

const MEMORY_MAX_TURNS = 8
const MEMORY_STALE_MS = 7 * 24 * 60 * 60_000

/**
 * Pure + exported for tests: keep only valid turns, newest last, capped to
 * MEMORY_MAX_TURNS (4 full exchanges) — the model sees the thread, not the
 * archive.
 */
export function trimMemory(turns: unknown, max = MEMORY_MAX_TURNS): AgentTurn[] {
  if (!Array.isArray(turns)) return []
  return (turns as unknown[])
    .filter(
      (t): t is AgentTurn =>
        Boolean(t) &&
        typeof t === 'object' &&
        ((t as AgentTurn).role === 'user' || (t as AgentTurn).role === 'assistant') &&
        typeof (t as AgentTurn).content === 'string' &&
        Boolean((t as AgentTurn).content?.trim()),
    )
    .slice(-max)
}

function memoryKey(subject: AgentSubject): string {
  return `agent:mem:${subject.kind}:${subject.id}`
}

/**
 * Persisted per-subject conversation memory (DataCache KV — survives cold
 * starts and redeploys on Turso). The old Telegram bot kept history in a
 * process-local Map, which silently forgot every follow-up on a serverless
 * recycle; this is the durable replacement.
 */
export async function loadAgentMemory(subject: AgentSubject): Promise<AgentTurn[]> {
  try {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key: memoryKey(subject) } })
    if (!row) return []
    if (Date.now() - Date.parse(row.updatedAt) > MEMORY_STALE_MS) return [] // stale — start fresh
    const parsed = JSON.parse(row.payload) as { turns?: unknown }
    return trimMemory(parsed?.turns)
  } catch {
    return [] // memory is an enhancement — never a blocker
  }
}

export async function saveAgentMemory(subject: AgentSubject, turns: AgentTurn[]): Promise<void> {
  try {
    await ensureSchema()
    const trimmed = trimMemory(turns)
    if (!trimmed.length) return
    await db.dataCache.upsert({
      where: { key: memoryKey(subject) },
      create: { key: memoryKey(subject), payload: JSON.stringify({ turns: trimmed }), updatedAt: new Date().toISOString() },
      update: { payload: JSON.stringify({ turns: trimmed }), updatedAt: new Date().toISOString() },
    })
  } catch {
    /* best-effort persistence */
  }
}

/* ------------------------------------------------------------ the agent loop */

export interface RunAgentOpts {
  subject: AgentSubject
  userText: string
  /** prior conversation turns (web: client history; telegram: persisted memory) */
  history?: AgentTurn[]
  /** pre-baked grounding lines for the CURRENT dashboard location (web context block) */
  contextLines?: string[]
  /** true when no live data at all is available (honest "no location" handling) */
  noContext?: boolean
  maxTokens?: number
  /** per-model-call timeout (ms) — keep below the route's maxDuration */
  callTimeoutMs?: number
  /** wall-clock budget for the WHOLE turn — the loop degrades honestly before it runs out */
  budgetMs?: number
  /** user switched tools OFF: pure conversation, no tool declarations at all */
  disableTools?: boolean
  onMeta?: (meta: { provider: string; model: string }) => void
}

/**
 * One full agent turn: system + context + history → (tool calls → results →
 * repeat, bounded) → final grounded answer. Never throws upward — callers get
 * a result or an exception they already know how to degrade from; here the
 * contract is: throws only when the PROVIDER layer failed (quota, no key…),
 * letting each surface use its existing NLP fallback.
 */
export async function runAgentTurn(opts: RunAgentOpts): Promise<AgentTurnResult> {
  const { subject, userText, history = [], contextLines = [], noContext = false } = opts
  const deadline = Date.now() + (opts.budgetMs ?? 50_000)
  const callTimeout = opts.callTimeoutMs ?? 20_000

  const contextBlock = noContext
    ? 'CONTEXT: No live AQI data was provided. For any place question, call get_air_snapshot. For settings questions call the matching read tool first.'
    : contextLines.length
      ? `CONTEXT — the user's CURRENT dashboard data (already live, no tool call needed for these numbers):\n${contextLines.join('\n')}`
      : 'CONTEXT: The user is on Telegram. Call get_air_snapshot for any place question; use their saved home area only when they say "here"/"yahan" without naming a place.'

  // Tools off (user's control-plane choice): pure conversation. The model is
  // told up front so it never promises a fetch it cannot make.
  const useTools = !opts.disableTools
  let contentsPrefixNote = ''
  if (!useTools) {
    contentsPrefixNote = 'TOOLS ARE DISABLED for this chat by the user. Answer from the CONTEXT block and general air-quality knowledge only; for questions about other places or settings changes, explain that live fetches and writes are switched off and how to re-enable them ("tools on", /tools on on Telegram, the settings row in the web chat panel).'
  }

  const contents: GeminiContent[] = [
    { role: 'user', parts: [{ text: `${contextBlock}${contentsPrefixNote ? `\n\n${contentsPrefixNote}` : ''}` }] },
    ...history.map((t) => ({ role: (t.role === 'user' ? 'user' : 'model') as 'user' | 'model', parts: [{ text: t.content }] })),
    { role: 'user', parts: [{ text: userText }] },
  ]

  let hops = 0
  let callsMade = 0
  const toolsUsed: string[] = []
  let lastSnapshot: AgentAirSnapshot | null = null
  let answeredModel: string | undefined
  let final = ''

  for (;;) {
    // wall-clock guard: serverless routes have a hard maxDuration — degrade
    // into the honest deterministic answer BEFORE the platform kills the call
    if (Date.now() > deadline - 8_000) {
      final =
        lastSnapshot
          ? `${deterministicFromSnapshot(lastSnapshot)}\n\n(That is the live data I pulled this turn — ask a follow-up for anything more.)`
          : 'I could not finish the full analysis within this turn — ask again in a moment and I will pick up where I left.'
      break
    }
    const { text, calls, model } = await aiAgentTurn(AGENT_SYSTEM_PROMPT, contents, {
      tools: useTools ? AGENT_TOOLS : undefined,
      temperature: 0.6,
      maxTokens: opts.maxTokens ?? 2048,
      timeoutMs: callTimeout,
      onMeta: (m) => {
        answeredModel = m.model
        opts.onMeta?.(m)
      },
    })
    if (model) answeredModel = model
    if (text.trim()) {
      final = text.trim()
      break
    }
    if (!calls.length) throw new Error('agent turn produced neither text nor tool calls')
    if (hops >= MAX_TOOL_ROUNDS || callsMade >= MAX_TOOL_CALLS) {
      // budget exhausted — answer honestly from whatever was actually fetched
      final =
        lastSnapshot
          ? `${deterministicFromSnapshot(lastSnapshot)}\n\n(That is the live data I pulled before hitting my tool budget for this turn — ask a follow-up for anything more.)`
          : 'I gathered part of the data but could not finish the analysis this turn — try asking again in a moment.'
      break
    }

    contents.push(functionCallContents(calls))
    for (const call of calls.slice(0, MAX_TOOL_CALLS - callsMade)) {
      const { result, snapshot } = await executeTool(call, subject)
      if (snapshot) lastSnapshot = snapshot
      toolsUsed.push(call.name)
      callsMade += 1
      contents.push(functionResponseContent(call.name, compactResult(result)))
    }
    hops += 1
  }

  return { reply: final, hops, toolsUsed, model: answeredModel }
}
