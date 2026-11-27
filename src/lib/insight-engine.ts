/**
 * Insight engine — cached AI suggestions for every page (dashboard, health,
 * compare, insights), shared by the /api/ai-insights route AND the cron
 * prefetch (which pre-warms the compare-page verdicts before peak hours).
 *
 * mode=situation — Insights page: what the atmosphere is doing
 * mode=health    — Health page: personalised, per-member actions
 * mode=compare   — Compare page: what the city ranking means for the reader
 *
 * Every answer is cached 2.5-3 h (subtle per-key jitter) against a 3-hour
 * time bucket, with a stale-while-error safety net — the model is hit about
 * once per AI refresh period per place, never per page load.
 */
import { aiChatText, type AiMessage } from './ai-provider'
import { extractJson } from './gemini'
import { cached, subtleTtlMs, aiTimeBucket } from './ai-cache'
import { readAiEntry, writeAiEntry, aiCacheScope } from './ai-store'

export interface MemberInsightCtx {
  name: string
  ageGroup: string
  conditions: string
  outdoorHours?: number
  location?: string
  aqi?: number
  risk?: string
}

export interface CompareCtx {
  rank?: number
  total?: number
  myAqi?: number
  dirtiest?: { name: string; aqi: number }
  cleanest?: { name: string; aqi: number }
}

export interface InsightBody {
  mode: 'situation' | 'health' | 'compare'
  location?: string
  aqi?: number
  category?: string
  dominant?: string
  readings?: string
  weather?: string
  dispersion?: string
  trend?: string
  bestWindow?: string | null
  weekly?: string
  whoNote?: string
  cigarettes?: number | null
  activities?: string
  members?: MemberInsightCtx[]
  compare?: CompareCtx
}

export interface InsightResult {
  headline: string
  points: string[]
  actions: string[]
  watch: string | null
  degraded?: boolean
  cached?: boolean
  model?: string
  /** human-readable reason the deterministic fallback was used (diagnostics) */
  reason?: string
}

const SHARED_RULES = `
RULES
- Ground EVERY number in the DATA BLOCK. Never invent events, sources or measurements.
- General meteorology (calm wind traps haze, rain scrubs air) is fine when consistent with the data.
- PLAIN TEXT only: no markdown syntax, no bold, no headings, no backticks.
- Concrete, mission-control tone; simple English; max ~28 words per point/action.
- Health guidance only — for severe symptoms direct the user to a doctor.`

const MODES: Record<InsightBody['mode'], string> = {
  situation: `You are AERO, air-quality analyst of AeroGuard (India, CPCB scale).
Produce a SITUATION ANALYSIS for the user's location.
Return JSON exactly like:
{"headline": "<=12 words, the single most important takeaway",
 "points": [3 or 4 analytical observations: current state, dominant pollutant implications, day pattern (morning/evening peaks), what the atmosphere will do next],
 "actions": [2 or 3 smart moves for the rest of the day, using the cleanest window if given],
 "watch": "<=20 words early-warning sign to monitor, or null"}${SHARED_RULES}`,
  health: `You are AERO, the household health officer of AeroGuard (India, CPCB scale).
Produce PERSONALISED guidance for the family in the DATA BLOCK (name members explicitly; consider each member's age, conditions, outdoor hours and — when present — the AQI at their own location).
If no members are listed, give household-level advice and include one action telling the user to add family members in the Health tab for per-person guidance.
Return JSON exactly like:
{"headline": "<=12 words, the family's headline risk or reassurance",
 "points": [3 or 4 observations about who is most exposed and why],
 "actions": [3 or 4 prioritised, member-specific actions (masks, timing, inhalers, indoor swaps, ventilation window)],
 "watch": "<=20 words symptom or sign to watch, or null"}${SHARED_RULES}`,
  compare: `You are AERO, analyst of AeroGuard's city CPCB ranking.
The reader is on the city comparison page. Explain what this city's rank means.
Return JSON exactly like:
{"headline": "<=12 words on how this city's air compares to the network",
 "points": [3 observations: where the city stands (rank), how its reading compares to the dirtiest and cleanest cities, what the delta means for residents today],
 "actions": [2 or 3 practical moves tied to the rank and AQI],
 "watch": "<=20 words, or null"}${SHARED_RULES}`,
}

function dataBlock(b: InsightBody): string {
  const lines: string[] = [`Mode: ${b.mode}`]
  if (b.location) lines.push(`Location: ${b.location}`)
  if (b.aqi != null) lines.push(`Current AQI (CPCB): ${b.aqi} — category "${b.category ?? 'unknown'}"`)
  if (b.dominant) lines.push(`Dominant pollutant: ${b.dominant}`)
  if (b.readings) lines.push(`Readings: ${b.readings}`)
  if (b.whoNote) lines.push(`WHO comparison: ${b.whoNote}`)
  if (b.cigarettes != null) lines.push(`PM2.5 cigarette equivalence: ~${b.cigarettes} cigarettes/day`)
  if (b.weather) lines.push(`Weather now: ${b.weather}`)
  if (b.dispersion) lines.push(`Dispersal: ${b.dispersion}`)
  if (b.trend) lines.push(`Trend: ${b.trend}`)
  if (b.bestWindow) lines.push(`Cleanest window ahead: ${b.bestWindow}`)
  if (b.weekly) lines.push(`Weekly pattern: ${b.weekly}`)
  if (b.activities) lines.push(`Activity verdicts: ${b.activities}`)
  if (b.members?.length) {
    lines.push(
      'FAMILY: ' +
        b.members
          .map((m) => {
            const bits = [m.name, m.ageGroup]
            if (m.conditions && m.conditions !== 'none') bits.push(m.conditions.replace(',', ', '))
            if (m.outdoorHours != null) bits.push(`~${m.outdoorHours}h outdoors/day`)
            if (m.location) bits.push(`at ${m.location}${m.aqi != null ? ` (AQI ${m.aqi})` : ''}`)
            if (m.risk) bits.push(m.risk)
            return bits.join(', ')
          })
          .join('; '),
    )
  }
  if (b.compare) {
    const c = b.compare
    if (c.rank != null && c.total) lines.push(`User rank: #${c.rank} of ${c.total} cities (1 = dirtiest)`)
    if (c.dirtiest) lines.push(`Dirtiest right now: ${c.dirtiest.name} (AQI ${c.dirtiest.aqi})`)
    if (c.cleanest) lines.push(`Cleanest right now: ${c.cleanest.name} (AQI ${c.cleanest.aqi})`)
    if (c.myAqi != null) lines.push(`User pinpoint AQI: ${c.myAqi}`)
  }
  return lines.join('\n')
}

/* ---------------- deterministic fallback (model unavailable) ---------------- */

function fallback(b: InsightBody): InsightResult {
  const aqi = b.aqi ?? 0
  const worsening = /worsen/i.test(b.trend ?? '')
  const loc = b.location ?? 'your location'
  const cat = b.category ?? 'air'

  if (b.mode === 'health') {
    const members = b.members ?? []
    const names = members.map((m) => m.name)
    return {
      headline: aqi >= 201 ? 'Unhealthy air — protect the sensitive members today' : aqi >= 101 ? 'Take care outdoors today' : 'Air is manageable today',
      points: [
        `${loc} is at AQI ${aqi} (${cat}); ${worsening ? 'and trending worse in the next hours' : 'trend is stable or improving'}.`,
        names.length
          ? `${names.slice(0, 3).join(', ')}${members.length > 3 ? ' and others' : ''} ${aqi >= 101 ? 'should shorten outdoor time.' : 'can follow normal routines.'}`
          : 'Add family members in the Health tab for per-person risk guidance.',
        b.bestWindow ? `The cleanest window today is ${b.bestWindow} — schedule outdoor chores there.` : 'Check the cleanest window before planning outdoor time.',
      ],
      actions: [
        aqi >= 201 ? 'N95/FFP2 masks for everyone outdoors.' : aqi >= 101 ? 'Masks near traffic; keep outdoor exertion light.' : 'No special precautions needed.',
        aqi >= 101 ? 'Keep windows closed in peak hours; ventilate only in the cleanest window.' : 'Good day to ventilate the home naturally.',
        'Run a HEPA purifier if anyone has asthma or a lung condition.',
      ],
      watch: 'Watch for coughing, breathlessness or chest discomfort after outdoor time.',
      degraded: true,
    }
  }

  if (b.mode === 'compare') {
    const c = b.compare
    return {
      headline: c?.rank ? `#${c.rank} of ${c.total} cities — ${c.rank <= 10 ? 'among the most polluted' : c.rank <= 30 ? 'moderately polluted' : 'on the cleaner side'}` : `${loc} vs the city network`,
      points: [
        c?.rank ? `Your location ranks #${c.rank} of ${c.total} monitored cities.` : 'Live CPCB ranking refreshed every 10 minutes.',
        c?.dirtiest ? `Dirtiest now: ${c.dirtiest.name} (AQI ${c.dirtiest.aqi})${c.cleanest ? ` · cleanest: ${c.cleanest.name} (AQI ${c.cleanest.aqi})` : ''}.` : `Your pinpoint AQI is ${c?.myAqi ?? aqi}.`,
        `The delta column shows which cities breathe dirtier or cleaner air than your ${c?.myAqi ?? aqi}.`,
      ],
      actions: [aqi >= 201 ? 'Your air is unhealthy — mask up outdoors.' : aqi >= 101 ? 'Sensitive members should limit outdoor exertion.' : 'Air is acceptable for normal activity.'],
      watch: null,
      degraded: true,
    }
  }

  return {
    headline: aqi >= 201 ? 'Unhealthy air is dominating the day' : aqi >= 101 ? 'Moderate-to-poor air needs light planning' : 'Clean air day',
    points: [
      `${loc} sits at AQI ${aqi} (${cat})${b.dominant ? `, driven by ${b.dominant}` : ''}.`,
      worsening ? 'The next hours trend worse — tighten outdoor plans through the day.' : 'Trend is stable or improving — normal routines are fine.',
      b.weekly ?? 'Check the weekly rhythm chart for the daily peak pattern.',
    ],
    actions: [
      b.bestWindow ? `Use the ${b.bestWindow} window for errands and ventilation.` : 'Recheck the dashboard before evening plans.',
      aqi >= 201 ? 'Masks outdoors and purifiers indoors today.' : aqi >= 101 ? 'Keep intense workouts indoors.' : 'Enjoy the clean air.',
    ],
    watch: null,
    degraded: true,
  }
}

/* ---------------- cache key ---------------- */

function hashString(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

function sanitize(s: unknown): string {
  return typeof s === 'string' ? s.replace(/\*\*|__|`{1,3}/g, '').trim() : ''
}

/**
 * Cache key — identical between the route, the cron pre-warm and repeat
 * readers, so a warmed verdict is a hit for every later visitor of the page.
 */
export function insightCacheKey(body: InsightBody): string {
  return [
    aiCacheScope(), // provider+key fingerprint — rotations invalidate cached answers
    'ins',
    body.mode,
    body.location ?? 'unknown',
    Math.round((body.aqi ?? 0) / 25), // AQI band — small changes don't bust the cache
    hashString(`${body.trend ?? ''}|${body.bestWindow ?? ''}|${JSON.stringify(body.members ?? [])}|${JSON.stringify(body.compare ?? {})}`),
    aiTimeBucket(), // 3-hour AI refresh period
  ].join(':')
}

/** AI refresh period: 2.5 h base + 0-30 min deterministic per-key jitter. */
const TTL_BASE_MS = 150 * 60_000
const TTL_JITTER_MS = 30 * 60_000
const STALE_MS = 24 * 60 * 60_000

export interface ResolvedInsight extends InsightResult {
  cached?: boolean
  stale?: boolean
  source?: string
}

/**
 * Resolve one insight: persistent cache → model (memory-deduped) → stale
 * copy → deterministic fallback. Never throws.
 */
export async function resolveInsight(body: InsightBody): Promise<ResolvedInsight> {
  const key = insightCacheKey(body)
  const ttlMs = subtleTtlMs(key, TTL_BASE_MS, TTL_JITTER_MS)

  // 1. persistent AI cache — a fresh copy answers with ZERO model calls
  try {
    const stored = await readAiEntry(key, ttlMs, STALE_MS)
    if (stored && stored.source !== 'db-degraded') {
      const parsed = JSON.parse(stored.text) as InsightResult
      if (parsed && typeof parsed.headline === 'string') {
        return { ...parsed, cached: true, source: stored.source, ...(stored.model ? { model: stored.model } : {}) }
      }
    }
  } catch { /* malformed persisted copy — recompute below */ }

  try {
    const { value, state } = await cached<InsightResult>(key, {
      ttlMs,
      staleMs: STALE_MS,
      fn: async () => {
        const messages: AiMessage[] = [
          { role: 'assistant', content: MODES[body.mode] },
          { role: 'assistant', content: `DATA BLOCK:\n${dataBlock(body)}` },
          { role: 'user', content: 'Produce the JSON analysis now. Return ONLY the JSON object.' },
        ]
        let model: string | undefined
        const raw = await aiChatText(messages, {
          json: true,
          temperature: 0.6,
          maxTokens: 2048, // thinking models reason out of this budget first
          onMeta: (m) => { model = m.model },
        })
        const parsed = extractJson<Partial<InsightResult>>(raw)
        if (!parsed || typeof parsed.headline !== 'string' || !Array.isArray(parsed.points)) {
          throw new Error('Model returned unparseable insight JSON')
        }
        return {
          headline: sanitize(parsed.headline).slice(0, 120),
          points: parsed.points.map(sanitize).filter(Boolean).slice(0, 4),
          actions: (Array.isArray(parsed.actions) ? parsed.actions : []).map(sanitize).filter(Boolean).slice(0, 4),
          watch: sanitize(parsed.watch) || null,
          model,
        } as InsightResult
      },
    })

    // 2. persist for every later reader (other instances, cold starts, cron)
    await writeAiEntry(key, JSON.stringify(value), { model: value.model })
    return { ...value, cached: state === 'hit' }
  } catch (err) {
    // 3. provider failed — a stale persisted copy keeps the card alive
    try {
      const stored = await readAiEntry(key, ttlMs, STALE_MS)
      if (stored && stored.source !== 'db-degraded') {
        const parsed = JSON.parse(stored.text) as InsightResult
        if (parsed && typeof parsed.headline === 'string') {
          return {
            ...parsed,
            cached: true,
            stale: true,
            source: stored.source,
            reason: err instanceof Error ? err.message : 'AI provider unavailable',
          }
        }
      }
    } catch { /* fall through to the deterministic fallback */ }
    const reason = err instanceof Error ? err.message : 'AI provider unavailable'
    const fb = fallback(body)
    return { ...fb, degraded: true, cached: false, reason }
  }
}
