/**
 * AERO for Telegram — the queryable air-quality assistant inside the chat app.
 *
 * The bot turns the same backend everyone's browser uses into a conversational
 * endpoint: a user opens Telegram, messages the bot, and gets grounded answers
 * (live CPCB AQI, masks, forecasts, family-style guidance) plus notification
 * control — alerts on/off, threshold, home location — edited right there in
 * the chat. Nothing to install, nothing to sign up for.
 *
 * Transport: a Telegram webhook (POST /api/telegram/webhook). The webhook is
 * self-registered once a day by ensureTelegramWebhook() (called from /health
 * and from the scheduler), so a deployment with TELEGRAM_BOT_TOKEN set simply
 * works. Every incoming update is:
 *   1. deduplicated by update_id (Telegram retries on slow responses)
 *   2. stored/upserted as a TelegramChat row (alert prefs live here)
 *   3. routed — slash commands run instantly; anything else goes through the
 *      SAME pipeline as the in-app chat: native Gemini first, the AERO Lite
 *      NLP engine as fallback, every answer grounded in the live data block.
 *
 * Proactive messages ride the scheduler job `telegram-alerts`:
 *   - threshold breach ("AQI crossed your limit")
 *   - predictive ("AQI will cross your limit within ~2 hours")
 *   - Sunday IST weekly digest for opted-in chats
 *
 * Secrets: TELEGRAM_BOT_TOKEN (env) + a webhook secret — TELEGRAM_WEBHOOK_SECRET
 * (env) when the operator sets one, otherwise a random secret generated once
 * and persisted in the database (zero manual setup). Chats are identified by
 * Telegram chat id — no accounts needed.
 */

import { db, ensureSchema } from './db'
import { CITIES, categoryFor } from './aqi'
import { buildGeocode } from './air-data-core'
import { getAirQuality, airCacheKey } from './data-store'
import { aiProviderInfo } from './ai-provider'
import { nlpReply, nlpToolPlan, nlpToolConfirm, detectLanguage, classifyIntent, isRewritableIntent } from './nlp-chat'
import { localBrainTurn } from './local-brain'
import { localSlmEnabled, slmReady, prewarmSlm, prewarmEmbedder } from './local-ai'
import { sendTelegramText } from './messaging'
import { decryptField, encryptField } from './crypto'
import {
  routeTelegram,
  runAgentTurn,
  executeToolCall,
  hourlyFallbackNow,
  shiftLocalHour,
  loadAgentMemory,
  saveAgentMemory,
  type AgentSubject,
} from './agent'
import { loadAgentSettings, saveAgentSettings, describeSettings, type BrainMode } from './user-settings'

/* ------------------------------------------------------------ webhook config */

/**
 * Public base URL of this deployment (for the webhook registration).
 *
 * Resolution order:
 *   1. TELEGRAM_WEBHOOK_URL — optional explicit override
 *   2. the actual request origin (passed by routes that serve a user —
 *      makes preview deployments register their own webhook)
 *   3. VERCEL_PROJECT_PRODUCTION_URL / VERCEL_URL — injected by Vercel on
 *      every deployment automatically, so no manual env var is needed
 *   4. NEXT_PUBLIC_APP_URL — self-hosted override
 *   5. the production deployment (last-resort constant)
 */
export function appBaseUrl(originOverride?: string): string {
  const explicit = process.env.TELEGRAM_WEBHOOK_URL?.trim()
  if (explicit) return explicit.replace(/\/+$/, '')
  if (originOverride && /^https?:\/\//i.test(originOverride)) {
    return originOverride.replace(/\/+$/, '')
  }
  const fromVercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() ||
    process.env.VERCEL_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim()
  if (fromVercel) {
    return (fromVercel.startsWith('http') ? fromVercel : `https://${fromVercel}`).replace(/\/+$/, '')
  }
  return 'https://h2-s-air-mitra-2026.vercel.app'
}

export function telegramWebhookEndpoint(originOverride?: string): string {
  return `${appBaseUrl(originOverride)}/api/telegram/webhook`
}

export function telegramBotConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim())
}

let ensuredAt = 0

const WEBHOOK_SECRET_KEY = 'tg:webhook-secret'
const WEBHOOK_REGISTERED_KEY = 'tg:webhook-registered'

/** One-way FNV fingerprint — lets us compare "was THIS secret registered?" without storing it twice. */
function hashSecret(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

/**
 * The secret Telegram echoes back in the X-Telegram-Bot-Api-Secret-Token
 * header on every webhook delivery. Resolution:
 *   1. TELEGRAM_WEBHOOK_SECRET env (explicit operator override), else
 *   2. a random secret generated ONCE and persisted in the Setting table —
 *      zero manual env setup, survives redeploys, and never leaves the server
 *      except inside Telegram's own setWebhook call over HTTPS.
 * Returns null only if the database itself is unreachable — in that case the
 * webhook still registers (without a header requirement) so the bot keeps
 * working; validation is disabled while the secret is unknown.
 */
export async function webhookSecretValue(): Promise<string | null> {
  const env = process.env.TELEGRAM_WEBHOOK_SECRET?.trim()
  if (env) return env
  try {
    await ensureSchema()
    const row = await db.setting.findUnique({ where: { key: WEBHOOK_SECRET_KEY } })
    if (row?.value) return row.value
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    let secret = ''
    for (const b of bytes) secret += CODE_ALPHABET[b % CODE_ALPHABET.length]
    await db.setting.upsert({
      where: { key: WEBHOOK_SECRET_KEY },
      create: { key: WEBHOOK_SECRET_KEY, value: secret },
      update: { value: secret },
    })
    return secret
  } catch {
    return null
  }
}

/**
 * Timing-safe comparison for the incoming header vs the expected secret.
 * FAIL-CLOSED: a missing expected secret (DB outage, no env override) can
 * never authenticate a caller — the route answers 503 and Telegram retries
 * once the secret is resolvable. Authentication never "degrades to allow".
 */
export function webhookSecretMatches(expected: string | null, received: string | null): boolean {
  if (!expected) return false // fail closed — never authenticate without verification material
  if (!received || received.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ received.charCodeAt(i)
  return diff === 0
}

/**
 * Registers the webhook with Telegram (idempotent; refreshed daily). Never
 * throws — a Telegram outage must not take /health down.
 *
 * The skip check compares the URL *and* a fingerprint of the secret the
 * registration was made with (persisted in the DB). That is what makes the
 * auto-generated secret safe: the very first run after this feature ships
 * re-registers once WITH the secret, so Telegram starts sending the header
 * before the route begins enforcing it — the bot can never lock itself out.
 */
export async function ensureTelegramWebhook(force = false, originOverride?: string): Promise<{ ok: boolean; detail?: string }> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!token) return { ok: false, detail: 'TELEGRAM_BOT_TOKEN missing' }
  if (!force && Date.now() - ensuredAt < 24 * 60 * 60_000) return { ok: true, detail: 'recent' }
  const url = telegramWebhookEndpoint(originOverride)
  const secret = (await webhookSecretValue()) ?? undefined
  const fingerprint = `${url}#${secret ? hashSecret(secret) : 'none'}`
  try {
    const info = await tgApi(token, 'getWebhookInfo', {}, 8000)
    const current = (info as { result?: { url?: string } }).result?.url ?? ''
    let marker: string | null = null
    try {
      const row = await db.setting.findUnique({ where: { key: WEBHOOK_REGISTERED_KEY } })
      marker = row?.value ?? null
    } catch { /* marker unknown — err on the safe side and re-register */ }
    if (current === url && marker === fingerprint && !force) {
      ensuredAt = Date.now()
      return { ok: true, detail: 'already-registered' }
    }
    await tgApi(token, 'setWebhook', {
      url,
      ...(secret ? { secret_token: secret } : {}),
      // real array — Telegram's JSON API expects the list itself here
      allowed_updates: ['message'],
      drop_pending_updates: false,
    }, 8000)
    ensuredAt = Date.now()
    try {
      await db.setting.upsert({
        where: { key: WEBHOOK_REGISTERED_KEY },
        create: { key: WEBHOOK_REGISTERED_KEY, value: fingerprint },
        update: { value: fingerprint },
      })
    } catch { /* marker is an optimization — best effort */ }
    return { ok: true, detail: current ? 're-registered' : 'registered' }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'webhook registration failed' }
  }
}

async function tgApi(token: string, method: string, body: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`Telegram ${method} ${res.status}`)
  return res.json()
}

/* ------------------------------------------------------------ bot identity */

let botUsernameCache: { name: string; at: number } | null = null

/**
 * The bot's @username (needed to build t.me deep links). Cached 10 minutes;
 * never throws — callers degrade to a friendly "bot not reachable" state.
 */
export async function telegramBotUsername(): Promise<string | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!token) return null
  if (botUsernameCache && Date.now() - botUsernameCache.at < 10 * 60_000) return botUsernameCache.name
  try {
    const res = (await tgApi(token, 'getMe', {}, 8000)) as { result?: { username?: string } }
    const name = res.result?.username ?? null
    if (name) botUsernameCache = { name, at: Date.now() }
    return name
  } catch {
    return botUsernameCache?.name ?? null
  }
}

/* ------------------------------------------------------------ DataCache helpers */

const UPDATE_TTL_MS = 24 * 60 * 60_000
const ALERT_SPAM_GAP_MS = 6 * 60 * 60_000

async function cacheSeen(key: string, ttlMs: number): Promise<boolean> {
  try {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key } })
    if (row && Date.now() - Date.parse(row.updatedAt) < ttlMs) return true
    const updatedAt = new Date().toISOString()
    await db.dataCache.upsert({
      where: { key },
      create: { key, payload: '1', updatedAt },
      update: { payload: '1', updatedAt },
    })
    return false
  } catch {
    return false // DB hiccup — better a rare duplicate than a dropped answer
  }
}

/* ------------------------------------------------------------ chat state */

interface ChatRow {
  chatId: string
  alertsEnabled: boolean
  threshold: number
  locLabel: string | null
  locLat: number | null
  locLon: number | null
  /** linked AeroGuard account ("Connect Telegram") — enables the saved-home fallback */
  userId: string | null
}

async function upsertChatMeta(chatId: string, username?: string, firstName?: string): Promise<ChatRow> {
  await ensureSchema()
  const now = new Date().toISOString()
  const row = await db.telegramChat.upsert({
    where: { chatId },
    create: { chatId, username: username ?? null, firstName: firstName ?? null, updatedAt: now, lastSeenAt: now },
    update: { lastSeenAt: now, ...(username ? { username } : {}), ...(firstName ? { firstName } : {}) },
  })
  return {
    chatId: row.chatId,
    alertsEnabled: row.alertsEnabled,
    threshold: row.threshold,
    locLabel: row.locLabel,
    locLat: row.locLat,
    locLon: row.locLon,
    userId: row.userId,
  }
}

/**
 * Chat state that never blocks an answer: if the database hiccups, the bot
 * still replies with sensible defaults (alerts off, threshold 200) instead of
 * going silent — a transient Turso error must not eat the user's question.
 */
const DEFAULT_CHAT: Omit<ChatRow, 'chatId'> = {
  alertsEnabled: false,
  threshold: 200,
  locLabel: null,
  locLat: null,
  locLon: null,
  userId: null,
}

/** The agent subject for this chat — used by tool calls and the settings store. */
function telegramSubject(chat: ChatRow): AgentSubject {
  return {
    kind: 'telegram',
    id: chat.chatId,
    signedIn: Boolean(chat.userId),
    userId: chat.userId,
    telegramChat: {
      chatId: chat.chatId,
      threshold: chat.threshold,
      alertsEnabled: chat.alertsEnabled,
      locLabel: chat.locLabel,
      locLat: chat.locLat,
      locLon: chat.locLon,
    },
  }
}

async function chatStateFor(chatId: string, username?: string, firstName?: string): Promise<ChatRow> {
  try {
    return await upsertChatMeta(chatId, username, firstName)
  } catch (err) {
    console.error(
      '[telegram-bot] chat state unavailable, answering with defaults:',
      err instanceof Error ? err.message : 'db',
    )
    return { chatId, ...DEFAULT_CHAT }
  }
}

/* ------------------------------------------------------------ account linking */

export interface LinkedChatInfo {
  chatId: string
  username: string | null
  firstName: string | null
  alertsEnabled: boolean
  threshold: number
  locLabel: string | null
  lastSeenAt: string
}

const LINK_CODE_TTL_MS = 15 * 60_000
/** no 0/O/1/I — codes are read aloud and typed from a phone screen */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function randomCode(len = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len))
  let out = ''
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length]
  return out
}

/**
 * App side of "Connect Telegram": mint a one-time code bound to the signed-in
 * account. The UI deep-links the user to t.me/<bot>?start=<code>; the webhook
 * consumes it (below) and binds the chat. Expired/used rows are pruned on
 * every mint so the table stays tiny.
 */
export async function createTelegramLinkCode(userId: string): Promise<{ code: string; expiresAt: string }> {
  await ensureSchema()
  const nowIso = new Date().toISOString()
  try {
    await db.telegramLink.deleteMany({ where: { expiresAt: { lt: nowIso } } })
  } catch { /* housekeeping is best-effort */ }
  const code = randomCode()
  const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS).toISOString()
  await db.telegramLink.create({ data: { code, userId, createdAt: nowIso, expiresAt } })
  return { code, expiresAt }
}

export type LinkConsumeReason = 'unknown-code' | 'expired' | 'already-used'

export interface LinkConsumeResult {
  ok: boolean
  reason?: LinkConsumeReason
  /** home area seeded from the account's saved location (or already set) */
  location?: string | null
  /** alerts switched on automatically during linking */
  alertsOn?: boolean
  threshold?: number
}

/**
 * Webhook side of "Connect Telegram": validate the deep-link code and bind
 * the chat to the account. One chat per account — linking a new chat clears
 * the previous binding (that chat keeps its own prefs, just unlinked). The
 * linked chat is also registered (encrypted) as the account's browser-closed
 * Telegram alert channel, so the existing account-alert pipeline reaches it.
 *
 * "Start working directly": if the chat has no home area yet, the account's
 * saved location is seeded and alerts switch ON immediately.
 */
export async function consumeTelegramLinkCode(
  code: string,
  chatId: string,
): Promise<LinkConsumeResult> {
  await ensureSchema()
  const clean = code.trim().toUpperCase()
  const row = await db.telegramLink.findUnique({ where: { code: clean } })
  if (!row) return { ok: false, reason: 'unknown-code' }
  if (row.usedAt) return { ok: false, reason: 'already-used' }
  if (Date.parse(row.expiresAt) < Date.now()) return { ok: false, reason: 'expired' }

  const now = new Date().toISOString()
  await db.telegramLink.update({ where: { code: clean }, data: { chatId, usedAt: now } })

  // one chat per account — release any previous binding
  await db.telegramChat.updateMany({ where: { userId: row.userId, NOT: { chatId } }, data: { userId: null } })
  const chat = await upsertChatMeta(chatId) // make sure the row exists (prefs preserved)
  await db.telegramChat.update({ where: { chatId }, data: { userId: row.userId, updatedAt: now } })

  await db.alertChannel.deleteMany({ where: { userId: row.userId, kind: 'telegram' } })
  await db.alertChannel.create({ data: { userId: row.userId, kind: 'telegram', target: encryptField(chatId) } })

  // start working directly: seed the home area from the account's saved
  // locations when the chat has none, and switch alerts on
  let location: string | null = chat.locLabel
  let alertsOn = chat.alertsEnabled
  if (chat.locLat == null || chat.locLon == null) {
    try {
      const saved = await db.savedLocation.findFirst({
        where: { userId: row.userId },
        orderBy: { createdAt: 'desc' },
      })
      if (saved) {
        let label = saved.label
        try { label = decryptField(saved.label) } catch { /* label stored in plain text */ }
        await db.telegramChat.update({
          where: { chatId },
          data: { locLabel: label, locLat: saved.lat, locLon: saved.lon, updatedAt: new Date().toISOString() },
        })
        location = label
      }
    } catch { /* seeding is best-effort */ }
  }
  if (location && !alertsOn) {
    await db.telegramChat.update({ where: { chatId }, data: { alertsEnabled: true, updatedAt: new Date().toISOString() } })
    alertsOn = true
  }

  return { ok: true, location, alertsOn, threshold: chat.threshold }
}

/** Deletes this account's Telegram channel rows whose decrypted target is `chatId`. */
async function removeTelegramChannelFor(userId: string, chatId: string): Promise<void> {
  try {
    const rows = await db.alertChannel.findMany({ where: { userId, kind: 'telegram' } })
    for (const r of rows) {
      try {
        if (decryptField(r.target) === chatId) await db.alertChannel.delete({ where: { id: r.id } })
      } catch { /* malformed ciphertext — leave it alone */ }
    }
  } catch { /* channel cleanup is best-effort */ }
}

/** App-side disconnect: clear the account binding on every linked chat (prefs survive). */
export async function unlinkAccountTelegram(userId: string): Promise<{ chats: number }> {
  await ensureSchema()
  const rows = await db.telegramChat.findMany({ where: { userId } })
  for (const r of rows) {
    await db.telegramChat.update({ where: { chatId: r.chatId }, data: { userId: null, updatedAt: new Date().toISOString() } })
    await removeTelegramChannelFor(userId, r.chatId)
    void sendTelegramText(
      r.chatId,
      'AeroGuard account disconnected from this chat. The bot still answers questions here — reconnect any time from the web app (bell icon → Telegram assistant).',
    ).catch(() => undefined)
  }
  return { chats: rows.length }
}

/** The account's linked chat (if any) — read by the web app for the sync view. */
export async function linkedChatFor(userId: string): Promise<LinkedChatInfo | null> {
  await ensureSchema()
  const row = await db.telegramChat.findFirst({ where: { userId }, orderBy: { updatedAt: 'desc' } })
  if (!row) return null
  return {
    chatId: row.chatId,
    username: row.username,
    firstName: row.firstName,
    alertsEnabled: row.alertsEnabled,
    threshold: row.threshold,
    locLabel: row.locLabel,
    lastSeenAt: row.lastSeenAt,
  }
}

/* ------------------------------------------------------------ location resolution */

export interface ResolvedPlace { lat: number; lon: number; label: string; region: string }

const NOISE = /\b(aqi|air\s*quality|pollution|hawa|index|level|right\s*now|now|today|current|current(ly)|kya|hai|hain|ka|ki|ke|kya\s*hota|kaisa|kaisi|kaise|kitna|kitne|abhi|batao|dedo|dena|please|pls|mein|me|what'?s|whats|the|is|are|how|will|going|to|here|yaha|yahan|idhar|idher|my\s*area|my\s*place|my\s*location)\b/gi

/** "How's aqi here", "aqi yahan kaisa hai" — a place pronoun, never a geocodable place. */
export function mentionsHomeArea(text: string): boolean {
  return /\b(here|yaha|yahan|idhar|idher|my\s*area|my\s*place|my\s*location|mera\s*area|meri\s*location|ghar\s*ke\s*(pass|paas))\b/i.test(text)
}

/**
 * "aqi in Ghaziabad", "ghaziabad ka aqi kya hai", "aqi for Noida Sector 62
 * right now" → "Ghaziabad" / "Noida Sector 62". Strip-first (filler words
 * vanish everywhere), then split on a connector if one survived, so a
 * connector BEFORE the place ("ghaziabad ka aqi") still keeps the place.
 */
export function extractPlaceQuery(text: string): string | null {
  const cleaned = text.replace(/^\//, '').trim()
  const stripped = cleaned
    .replace(NOISE, ' ')
    .replace(/[?!.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(?:ka|ki|ke|hai|hain|batao|dedo)\b\s*$/i, '')
    .trim()
  if (!stripped) return null
  const m = stripped.match(/\b(?:in|at|for|near|of|from|about)\b\s+(.+)$/i)
  const raw = (m ? m[1] : stripped).trim()
  if (!raw || raw.length < 3) return null
  return raw
}

/** City list first (instant, exact coords), then Open-Meteo geocoding (India-first). */
export async function resolvePlace(query: string): Promise<ResolvedPlace | null> {
  const q = query.toLowerCase().trim()
  const direct = CITIES.find((c) => c.id === q)
  if (direct) return { lat: direct.lat, lon: direct.lon, label: direct.name, region: direct.region }
  const fuzzy = CITIES.find((c) => c.name.toLowerCase() === q || q.includes(c.name.toLowerCase()))
  if (fuzzy) return { lat: fuzzy.lat, lon: fuzzy.lon, label: fuzzy.name, region: fuzzy.region }

  try {
    const { results } = await buildGeocode(query)
    const india = results.find((r) => r.country === 'India') ?? results[0]
    if (india && Number.isFinite(india.lat) && Number.isFinite(india.lon)) {
      return {
        lat: india.lat,
        lon: india.lon,
        label: india.name,
        region: india.region || india.country,
      }
    }
  } catch { /* geocoder down — fall through */ }
  return null
}

async function placeFor(chat: ChatRow, argText: string | null): Promise<ResolvedPlace | null> {
  if (argText) {
    const resolved = await resolvePlace(argText)
    if (resolved) return resolved
  }
  if (chat.locLat != null && chat.locLon != null) {
    return { lat: chat.locLat, lon: chat.locLon, label: chat.locLabel ?? 'your saved location', region: '' }
  }
  // linked chat without its own home area → fall back to the account's newest
  // saved place, so "aqi here" works right after Connect even before /location
  if (chat.userId) {
    try {
      const saved = await db.savedLocation.findFirst({
        where: { userId: chat.userId },
        orderBy: { createdAt: 'desc' },
      })
      if (saved && Number.isFinite(saved.lat) && Number.isFinite(saved.lon)) {
        let label = saved.label
        try { label = decryptField(saved.label) } catch { /* label stored in plain text */ }
        return { lat: saved.lat, lon: saved.lon, label: label || 'your saved location', region: '' }
      }
    } catch { /* best-effort fallback — degraded state handled by the caller */ }
  }
  return null
}

/* ------------------------------------------------------------ grounded context */

export interface AirSnapshot {
  label: string
  aqi: number
  /** the location's LOCAL wall-clock "now" ("YYYY-MM-DDTHH") from the payload —
   *  forecast windows are computed in THIS clock, never UTC (v4.6 audit fix) */
  localTime?: string
  category: string
  dominant: string | null
  pollutants: string
  weather: string
  trend: string
  bestWindow: string | null
  dispersion: string
  sourceLabel: string
  hourly: Array<{ time: string; aqi: number | null }>
  daily: Array<{ date: string; label: string; aqi: number | null; max: number | null; isPast: boolean }>
  /** true when served from the backend cache after the live read failed — grounded, but labeled */
  stale?: boolean
  /** minutes since the cached snapshot was written (stale answers only) */
  cachedAgeMin?: number
}

/** Reads the backend's own store (never the upstream) for one place. */
async function snapshotFor(place: ResolvedPlace): Promise<AirSnapshot | null> {
  const params = new URLSearchParams({
    lat: String(place.lat),
    lon: String(place.lon),
    name: place.label,
    region: place.region,
  })
  const { value } = await getAirQuality(params)
  const p = value as {
    aqi: number
    category: { label: string }
    dominant?: { name?: string } | null
    pollutants: Array<{ name: string; value: number | null; unit: string }>
    weather: { temperature: number | null; humidity: number | null; windSpeed: number | null; windDirection: number | null }
    trend: { direction: string; deltaPct: number }
    bestWindow?: { pretty: string } | null
    analysis?: { dispersion?: { note?: string } }
    source?: { label?: string }
    localTime?: string
    hourly: Array<{ time: string; aqi: number | null }>
    daily: Array<{ date: string; label: string; aqi: number | null; max: number | null; isPast: boolean }>
    city?: { name?: string }
  }
  if (!p || !Number.isFinite(p.aqi)) return null
  const w = p.weather ?? {}
  return {
    label: `${place.label}${place.region ? `, ${place.region}` : ''}`,
    aqi: p.aqi,
    category: p.category?.label ?? categoryFor(p.aqi).label,
    dominant: p.dominant?.name ?? null,
    pollutants: (p.pollutants ?? [])
      .filter((x) => x.value != null)
      .map((x) => `${x.name} ${Math.round(x.value as number)}${x.unit}`)
      .join(', ') || 'not reported',
    weather: [
      w.temperature != null ? `${Math.round(w.temperature)}°C` : null,
      w.humidity != null ? `${w.humidity}% humidity` : null,
      w.windSpeed != null ? `wind ${w.windSpeed.toFixed(1)} km/h` : null,
    ].filter(Boolean).join(', ') || 'unavailable',
    trend: p.trend
      ? `${p.trend.direction} (${p.trend.deltaPct > 0 ? '+' : ''}${p.trend.deltaPct}% next 6h)`
      : 'stable',
    bestWindow: p.bestWindow?.pretty ?? null,
    dispersion: p.analysis?.dispersion?.note ?? '',
    sourceLabel: p.source?.label ?? 'CPCB NAQI (0-500)',
    localTime: typeof p.localTime === 'string' ? p.localTime : undefined,
    hourly: (p.hourly ?? []).map((h) => ({ time: h.time, aqi: h.aqi })),
    daily: (p.daily ?? []).map((d) => ({ date: d.date, label: d.label, aqi: d.aqi, max: d.max, isPast: d.isPast })),
  }
}

/**
 * Last-resort grounding: when the live read fails but the backend's own
 * DataCache still holds an earlier snapshot for this place, serve it clearly
 * labeled as cached — an AQI answer that says its age beats a capability
 * dump. Parses the cache row directly (no upstream call, no refresh storm).
 */
async function staleSnapshotFor(place: ResolvedPlace): Promise<AirSnapshot | null> {
  try {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key: airCacheKey(place.lat, place.lon) } })
    if (!row) return null
    const ageMin = Math.round((Date.now() - Date.parse(row.updatedAt)) / 60_000)
    if (!Number.isFinite(ageMin) || ageMin < 0 || ageMin > 24 * 60) return null
    const p = JSON.parse(row.payload) as {
      aqi?: number
      category?: { label?: string }
      dominant?: { name?: string } | null
      pollutants?: Array<{ name: string; value: number | null; unit: string }>
      weather?: { temperature?: number | null; humidity?: number | null; windSpeed?: number | null }
      trend?: { direction?: string; deltaPct?: number }
      bestWindow?: { pretty?: string } | null
      analysis?: { dispersion?: { note?: string } }
      source?: { label?: string }
      hourly?: Array<{ time: string; aqi: number }>
      daily?: Array<{ date: string; label: string; aqi: number; max: number; isPast: boolean }>
    }
    if (!Number.isFinite(p?.aqi)) return null
    const w = p.weather ?? {}
    return {
      label: `${place.label}${place.region ? `, ${place.region}` : ''}`,
      aqi: p.aqi as number,
      category: p.category?.label ?? categoryFor(p.aqi as number).label,
      dominant: p.dominant?.name ?? null,
      pollutants: (p.pollutants ?? [])
        .filter((x) => x.value != null)
        .map((x) => `${x.name} ${Math.round(x.value as number)}${x.unit}`)
        .join(', ') || 'not reported',
      weather: [
        w.temperature != null ? `${Math.round(w.temperature)}°C` : null,
        w.humidity != null ? `${w.humidity}% humidity` : null,
        w.windSpeed != null ? `wind ${w.windSpeed.toFixed(1)} km/h` : null,
      ].filter(Boolean).join(', ') || 'unavailable',
      trend: p.trend?.direction
        ? `${p.trend.direction} (${(p.trend.deltaPct ?? 0) > 0 ? '+' : ''}${p.trend.deltaPct ?? 0}% next 6h)`
        : 'stable',
      bestWindow: p.bestWindow?.pretty ?? null,
      dispersion: p.analysis?.dispersion?.note ?? '',
      sourceLabel: p.source?.label ?? 'CPCB NAQI (0-500)',
      hourly: (p.hourly ?? []).map((h) => ({ time: h.time, aqi: h.aqi })),
      daily: (p.daily ?? []).map((d) => ({ date: d.date, label: d.label, aqi: d.aqi, max: d.max, isPast: d.isPast })),
      stale: ageMin >= 15,
      cachedAgeMin: ageMin,
    }
  } catch {
    return null
  }
}

/**
 * Live read with ONE gentle retry — a single upstream blip (Open-Meteo burst
 * 429, momentary DNS hiccup) must not turn a grounded answer into a degraded
 * "can't reach" reply. The kv-cache has no negative caching, so a retry after
 * a short pause genuinely re-fetches.
 */
async function snapshotWithRetry(place: ResolvedPlace, attempts = 2): Promise<AirSnapshot | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const snap = await snapshotFor(place)
      if (snap) return snap
    } catch { /* transient upstream error — retry once */ }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1200))
  }
  return null
}

function liveDataBlock(s: AirSnapshot): string {
  const ageNote = s.stale && s.cachedAgeMin ? ` (cached, ${s.cachedAgeMin} min old)` : ''
  const lines = [
    `Location: ${s.label}${ageNote}`,
    `Current AQI (CPCB 0-500): ${s.aqi} — category "${s.category}"`,
    s.dominant ? `Dominant pollutant: ${s.dominant}` : null,
    `Readings: ${s.pollutants}`,
    `Weather now: ${s.weather}`,
    `Next-hours trend: ${s.trend}`,
    s.bestWindow ? `Cleanest 3-hour window ahead: ${s.bestWindow}` : null,
    s.dispersion ? `Atmosphere: ${s.dispersion}` : null,
    `Headline source: ${s.sourceLabel}`,
  ].filter(Boolean)
  return lines.join('\n')
}

/* ------------------------------------------------------------ AI + NLP answers */

/** per-chat short memory for multi-turn follow-ups (serverless-ephemeral is fine) */
const HISTORY = new Map<string, Array<{ role: string; content: string }>>()
const HISTORY_MAX = 10

async function answerNatural(
  subject: AgentSubject,
  text: string,
  snap: AirSnapshot | null,
  noPlace = false,
  settings?: Awaited<ReturnType<typeof loadAgentSettings>>,
): Promise<string> {
  const chatId = subject.id
  const history = HISTORY.get(chatId) ?? []
  history.push({ role: 'user', content: text })
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX)

  let reply = ''
  if (!reply) {
    const nlpCtx = snap ? {
      location: snap.label,
      aqi: snap.aqi,
      category: snap.category,
      dominant: snap.dominant ?? undefined,
      trend: snap.trend,
      bestWindow: snap.bestWindow,
      weather: snap.weather,
      dispersion: snap.dispersion,
      alerts: subject.telegramChat
        ? { enabled: subject.telegramChat.alertsEnabled, threshold: subject.telegramChat.threshold, home: subject.telegramChat.locLabel }
        : undefined,
      brainMode: settings?.brainMode,
      toolsEnabled: settings?.toolsEnabled,
      surface: 'telegram' as const,
    } : (noPlace ? { noLocation: true, brainMode: settings?.brainMode, toolsEnabled: settings?.toolsEnabled, surface: 'telegram' as const } : {
      brainMode: settings?.brainMode,
      toolsEnabled: settings?.toolsEnabled,
      surface: 'telegram' as const,
    })
    const nlpText = nlpReply(history, nlpCtx)

    // v4.4 SLM-first (same policy as the web chat): data/knowledge intents
    // build their verified text here and the on-device SLM composes the final
    // reply from it; open-ended / off-topic questions go straight to the tier.
    // Telegram nuance: the webhook has ~30 s, so a REWRITE only happens when
    // the SLM session is already warm on this instance — a cold download is
    // allowed only for open-ended asks where the SLM is the only brain. Either
    // way localBrainTurn prewarms in the background, so the next turn is warm.
    const intent = text ? classifyIntent(text) : null
    const rewriteable = isRewritableIntent(intent) && Boolean(nlpText) && slmReady()
    const openEnded = !nlpText || intent === 'off_topic'
    if ((rewriteable || openEnded) && localSlmEnabled()) {
      try {
        const local = await localBrainTurn({
          subject,
          question: text,
          history: history.slice(0, -1),
          facts: snap ? liveDataBlock(snap).split('\n').map((l) => l.trim()).filter(Boolean) : [],
          toolsEnabled: settings?.toolsEnabled ?? true,
          surface: 'telegram',
          budgetMs: 14_000,
          preferredTemplate: rewriteable ? (nlpText ?? undefined) : undefined,
        })
        if (local?.text) reply = local.text
      } catch (err) {
        console.warn('[telegram-bot] local brain failed:', err instanceof Error ? err.message : err)
      }
    }

    if (!reply) {
      reply = nlpText || 'Ask me about air quality — "aqi in Ghaziabad", "kya mask pehnu", "forecast for tomorrow", "alerts on". Or send /settings to see what I can do.'
    }
  }
  history.push({ role: 'assistant', content: reply })
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX)
  HISTORY.set(chatId, history)

  // persist the exchange into the SHARED durable agent memory so later agent
  // turns (and mode switches) keep the thread across cold starts
  try {
    const mem = await loadAgentMemory(subject)
    await saveAgentMemory(subject, [
      ...mem,
      { role: 'user', content: text },
      { role: 'assistant', content: reply },
    ])
  } catch { /* memory is best-effort */ }

  return reply.slice(0, 3800)
}

/* ------------------------------------------------------------ message formatting */

function snapSummary(s: AirSnapshot): string {
  const lines = [
    `${s.label} — AQI ${s.aqi} (${s.category})`,
    s.dominant ? `Dominant pollutant: ${s.dominant}` : null,
    `Trend: ${s.trend}`,
    s.bestWindow ? `Cleanest window: ${s.bestWindow}` : null,
    `Source: ${s.sourceLabel}`,
  ].filter(Boolean)
  return lines.join('\n')
}

function forecastSummary(s: AirSnapshot): string {
  // local wall-clock now — comparing local stamps against UTC shifted every
  // Indian forecast window by 5.5 hours (v4.6 timezone-correctness fix)
  const localNow = s.localTime?.slice(0, 13) ?? hourlyFallbackNow(s.hourly)
  const nowIdx = Math.max(0, s.hourly.findIndex((h) => h.time.slice(0, 13) >= localNow))
  const next6 = s.hourly.slice(nowIdx + 1, nowIdx + 7).filter((h) => h.aqi != null)
  const next24 = s.hourly.slice(nowIdx + 1, nowIdx + 25).filter((h) => h.aqi != null)
  const lines = [snapSummary(s)]
  if (next6.length) {
    const peak = next6.reduce((a, b) => ((b.aqi as number) > (a.aqi as number) ? b : a))
    lines.push(`Next 6h: mean ~${Math.round(next6.reduce((t, h) => t + (h.aqi as number), 0) / next6.length)}, peak AQI ${peak.aqi} around ${peak.time.slice(11, 16)} IST`)
  }
  if (next24.length) {
    const peak24 = next24.reduce((a, b) => ((b.aqi as number) > (a.aqi as number) ? b : a))
    lines.push(`Next 24h: peak AQI ${peak24.aqi} around ${peak24.time.slice(11, 16)} IST`)
  }
  lines.push('Hourly forecast: CAMS model (Open-Meteo), CPCB 0-500 scale.')
  return lines.join('\n').slice(0, 3800)
}


function digestSummary(s: AirSnapshot): string {
  const past = s.daily.filter((d) => d.isPast && d.aqi != null)
  if (!past.length) return snapSummary(s)
  const mean = Math.round(past.reduce((t, d) => t + (d.aqi as number), 0) / past.length)
  const worst = past.reduce((a, b) => ((b.max as number) > (a.max as number) ? b : a))
  const best = past.reduce((a, b) => ((b.aqi as number) < (a.aqi as number) ? b : a))
  return [
    `Weekly air report — ${s.label}`,
    `7-day mean AQI ${mean} · peak ${worst.max} (${worst.label}) · cleanest day ${best.label} (mean ${best.aqi})`,
    `Current: AQI ${s.aqi} (${s.category}) · ${s.trend}`,
  ].join('\n')
}

/* ------------------------------------------------------------ command handlers */

function helpText(): string {
  return [
    'AeroGuard bot — India\'s air, on demand (CPCB NAQI, 0-500).',
    '',
    'Commands:',
    '/aqi [place] — live AQI now ("aqi in Crossing Republik")',
    '/forecast [place] — next 6-24 hours',
    '/alerts on|off — threshold + predictive alerts to this chat',
    '/threshold <number> — your AQI limit (default 200)',
    '/location <place> — set this chat\'s home location',
    '/digest — your weekly air report now',
    '/settings — full status card (brain, tools, alerts, home)',
    '/mode auto|gemini|nlp — pick the answering brain',
    '/tools on|off — allow the agent live fetches + settings writes',
    '/reset — forget this conversation\'s memory',
    '/help — this menu',
    '',
    'Connected from the app? Alert settings sync both ways — change them here (/alerts, /threshold, /location) or in the web app, they stay in step.',
    '',
    'Or just ask in plain words — I am an agent now: "compare Delhi and Mumbai", "will AQI cross 300 tonight in Ghaziabad?", "set my alert limit to 150", "should the kids play outside?" — English, Hindi, Hinglish all work. Settings work in plain language too ("alerts off", "nlp mode karo").',
    '',
    'First time? Set your area once: /location Ghaziabad — then /alerts on. Or send /settings to see everything at once.',
  ].join('\n')
}

/** Map a /mode argument (aliases included) to a BrainMode, or null. Pure. */
export function modeFromArg(arg: string): BrainMode | null {
  const a = (arg ?? '').trim().toLowerCase()
  if (/^(auto|automatic|hybrid|default|normal|dono|both)$/.test(a)) return 'auto'
  // the remote agent was retired as a user-facing brain in v4.4 — gemini
  // aliases land on Auto, which now runs the on-device SLM
  if (/^(gemini|ai|agent|smart|google)$/.test(a)) return 'auto'
  if (/^(nlp|lite|offline|basic|fast|simple)$/.test(a)) return 'nlp'
  return null
}

async function replyForCommand(chat: ChatRow, raw: string, settings: Awaited<ReturnType<typeof loadAgentSettings>>): Promise<string | null> {
  const [cmdRaw, ...rest] = raw.trim().split(/\s+/)
  const cmd = cmdRaw.toLowerCase().replace(/@.*$/, '') // strip @botname suffix
  const arg = rest.join(' ').trim()

  switch (cmd) {
    case '/start': {
      // deep link from the web app: /start <CODE> binds this chat to the account
      const argCode = arg.trim()
      if (/^[A-Z0-9]{6,10}$/i.test(argCode)) {
        const res = await consumeTelegramLinkCode(argCode, chat.chatId)
        if (res.ok) {
          const lines = ['Connected! This chat is now linked to your AeroGuard account.', '']
          if (res.location && res.alertsOn) {
            lines.push(
              `Watching ${res.location} right now — alerts are ON (threshold ${res.threshold ?? 200}).`,
              '',
            )
          } else if (res.location) {
            lines.push(`Home area: ${res.location}. Send /alerts on to start watching it.`, '')
          } else {
            lines.push('Set your home area once: /location <your area> — then /alerts on.', '')
          }
          lines.push(
            'Alert settings edited in the web app show up in this chat — and /alerts, /threshold, /location here update the app.',
            'Ask anything, any style: "aqi abhi kaisa hai?", "forecast for tomorrow", "should the kids play outside?"',
          )
          return lines.join('\n')
        }
        const why =
          res.reason === 'expired'
            ? 'That connect code expired (codes live 15 minutes).'
            : res.reason === 'already-used'
              ? 'That connect code was already used.'
              : 'I could not match that connect code.'
        return `${why} Open the AeroGuard web app → bell icon → Telegram assistant → Connect, and try again.`
      }
      return [
        'AeroGuard at your service — pinpoint CPCB air quality for any place in India, right here in chat.',
        '',
        'Quick setup: /location <your area>  then  /alerts on',
        'Then simply ask: "aqi abhi kaisa hai?", "forecast for tomorrow", "should the kids play outside?"',
        '',
        'Tip: connect this chat to your AeroGuard account from the web app (bell icon → Telegram assistant) and your alert settings sync both ways.',
        '',
        helpText(),
      ].join('\n')
    }
    case '/help':
      return helpText()
    case '/aqi': {
      const place = await placeFor(chat, extractPlaceQuery(arg) ?? (arg.trim() || null))
      if (!place) return 'Tell me a place — try "/aqi Ghaziabad" or "/aqi in Noida Sector 62".'
      const snap = await snapshotWithRetry(place)
      return snap ? snapSummary(snap) : `Could not read air data for ${place.label} right now — try again in a minute.`
    }
    case '/forecast': {
      const place = await placeFor(chat, extractPlaceQuery(arg) ?? (arg.trim() || null))
      if (!place) return 'Tell me a place — try "/forecast Ghaziabad".'
      const snap = await snapshotWithRetry(place)
      return snap ? forecastSummary(snap) : `Could not read air data for ${place.label} right now.`
    }
    case '/alerts': {
      const mode = arg.toLowerCase()
      if (mode === 'on' || mode === 'start') {
        if (chat.locLat == null) return 'Set your home location first: /location <place> — then alerts know which air to watch.'
        await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { alertsEnabled: true, updatedAt: new Date().toISOString() } })
        return `Alerts ON. I will message this chat when AQI crosses ${chat.threshold} at ${chat.locLabel}, plus a heads-up ~2 hours before a predicted crossing and a Sunday weekly report.`
      }
      if (mode === 'off' || mode === 'stop') {
        await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { alertsEnabled: false, updatedAt: new Date().toISOString() } })
        return 'Alerts OFF for this chat. /alerts on to re-enable.'
      }
      return `Alerts are currently ${chat.alertsEnabled ? 'ON' : 'OFF'} (threshold ${chat.threshold}${chat.locLabel ? `, home ${chat.locLabel}` : ''}). Change with "/alerts on", "/alerts off", "/threshold <n>".`
    }
    case '/threshold': {
      const n = Number.parseInt(arg, 10)
      if (!Number.isFinite(n) || n < 30 || n > 480) {
        return 'Pick a number between 30 and 480 on the CPCB scale — e.g. "/threshold 200" (Poor start) or "/threshold 100" (stricter).'
      }
      await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { threshold: n, updatedAt: new Date().toISOString() } })
      return `Threshold set to AQI ${n}. I will alert this chat when the air at your location crosses it${chat.alertsEnabled ? '' : ' (alerts are currently OFF — "/alerts on" to enable)'}.`
    }
    case '/location': {
      if (!arg) return 'Usage: /location <place> — e.g. "/location Crossing Republik" or "/location Delhi".'
      const place = await resolvePlace(arg)
      if (!place) return `Could not find "${arg}". Try a nearby city or landmark name.`
      await db.telegramChat.update({
        where: { chatId: chat.chatId },
        data: { locLabel: `${place.label}${place.region ? `, ${place.region}` : ''}`, locLat: place.lat, locLon: place.lon, updatedAt: new Date().toISOString() },
      })
      return `Home location set: ${place.label}${place.region ? `, ${place.region}` : ''}. Now "/alerts on" to watch it, or ask "aqi abhi kaisa hai?" any time.`
    }
    case '/digest': {
      const place = await placeFor(chat, null)
      if (!place) return 'Set a home location first: /location <place>.'
      const snap = await snapshotWithRetry(place)
      return snap ? digestSummary(snap) : 'Air data is not answering right now — try again shortly.'
    }
    case '/settings': {
      const lines = [
        'AERO control panel — this chat',
        '',
        ...describeSettings(settings),
        `Alerts: ${chat.alertsEnabled ? 'ON' : 'OFF'} · threshold AQI ${chat.threshold}${chat.locLabel ? ` · home ${chat.locLabel}` : ''}`,
        '',
        'Switch the brain with /mode auto|nlp — Auto (default) answers with the on-device SLM grounded in our live AQI database; NLP is the instant deterministic engine. Both are zero remote quota.',
        settings.toolsEnabled
          ? 'Everything is set — just ask: "compare Delhi and Mumbai", "set my limit to 150", "alerts off".'
          : 'Tools are OFF: I answer conversation-only right now — /tools on to re-enable live fetches and settings writes.',
      ]
      return lines.join('\n')
    }
    case '/mode': {
      const subject = telegramSubject(chat)
      if (!arg) {
        return [
          `Current brain mode: ${settings.brainMode.toUpperCase()}.`,
          '',
          'auto — the on-device SLM answers, grounded in our live AQI database via RAG (recommended, zero remote quota)',
          'nlp — always the deterministic NLP engine: instant, still runs tools',
          '',
          'Switch: "/mode auto" or "/mode nlp". (Gemini was retired in v4.4 — Auto runs the on-device SLM now.)',
        ].join('\n')
      }
      const mode = modeFromArg(arg)
      if (!mode) return 'Pick one: "/mode auto", "/mode nlp".'
      const retiredAsk = /^(gemini|ai|agent|smart|google)$/i.test(arg.trim())
      const saved = await saveAgentSettings(subject, { brainMode: mode })
      const note = retiredAsk
        ? 'Gemini was retired as an answering brain in v4.4 — Auto now runs the on-device SLM (≤150 MB, zero remote quota) grounded in our own live data.'
        : mode === 'auto'
          ? 'The on-device SLM answers, grounded in our live AQI database via RAG — zero remote quota, tools included.'
          : 'Deterministic engine — instant answers, tools still work.'
      return `Brain mode set to ${mode.toUpperCase()}${saved.persisted ? '' : ' (not saved to the database — retry shortly)'}. ${note}`
    }
    case '/tools': {
      const subject = telegramSubject(chat)
      if (!arg) {
        return settings.toolsEnabled
          ? 'Agent tools are ON — I can fetch any Indian place live and change your settings from this chat. Send "/tools off" to lock me to conversation-only.'
          : 'Agent tools are OFF — conversation-only answers, no live fetches or writes. Send "/tools on" to unlock.'
      }
      const on = /^(on|enable|chalu|shuru)$/i.test(arg)
      const off = /^(off|disable|band)$/i.test(arg)
      if (!on && !off) return 'Usage: /tools on  or  /tools off.'
      const saved = await saveAgentSettings(subject, { toolsEnabled: on })
      return on
        ? `Agent tools ON${saved.persisted ? '' : ' (not saved to the database — retry shortly)'} — live fetches and settings writes are allowed again.`
        : `Agent tools OFF${saved.persisted ? '' : ' (not saved to the database — retry shortly)'} — conversation-only. Commands like /threshold and /alerts keep working.`
    }
    case '/reset': {
      const subject = telegramSubject(chat)
      const { result } = await executeToolCall(subject, 'reset_memory', {})
      const r = result as { ok?: boolean; forgotten?: boolean }
      return r?.ok
        ? 'Memory cleared — fresh start. This conversation\'s history is forgotten; settings (alerts, threshold, home, mode) stay as they are.'
        : 'I could not clear the memory just now (the database blinked) — try again in a few seconds.'
    }
    case '/stop':
      await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { alertsEnabled: false, updatedAt: new Date().toISOString() } })
      return 'Alerts OFF for this chat.'
    default:
      return null // not a command — natural language path
  }
}

/* ------------------------------------------------------------ update pipeline */

export interface TelegramMessage {
  message_id?: number
  chat?: { id?: number | string; username?: string; first_name?: string; type?: string }
  text?: string
}
export interface TelegramUpdate {
  update_id?: number
  message?: TelegramMessage
  edited_message?: TelegramMessage
}

/**
 * One webhook update → the reply text (no sending). Never throws.
 * Exported so the E2E/unit harness can assert on the FULL pipeline —
 * routing, grounding, NLP, commands — without sending real Telegram messages.
 */
export async function replyForUpdate(update: TelegramUpdate): Promise<{ chatId: string | null; reply: string | null; detail?: string }> {
  const msg = update.message ?? update.edited_message
  const chatId = msg?.chat?.id != null ? String(msg.chat.id) : null
  const text = msg?.text?.trim()
  if (!chatId || !text) return { chatId, reply: null, detail: 'no text message' }

  // Telegram retries webhook deliveries it did not acknowledge fast enough —
  // this dedupe makes a retry a no-op instead of a double reply.
  if (update.update_id != null && (await cacheSeen(`tg:upd:${update.update_id}`, UPDATE_TTL_MS))) {
    return { chatId, reply: null, detail: 'duplicate update — skipped' }
  }

  const chat = await chatStateFor(chatId, msg?.chat?.username, msg?.chat?.first_name)
  // ---- control plane: the chat's chosen brain + tool permission ----
  const settings = await loadAgentSettings(telegramSubject(chat))

  // v4.4: warm the on-device models in the background on EVERY message — the
  // downloads overlap this turn's deterministic work, so the next natural
  // question on this instance is already SLM-ready (nothing fetched twice)
  if (localSlmEnabled() && !text.startsWith('/')) {
    void prewarmEmbedder().catch(() => undefined)
    void prewarmSlm().catch(() => undefined)
  }

  let reply: string | null = null
  if (text.startsWith('/')) {
    try {
      reply = (await replyForCommand(chat, text, settings)) ?? helpText()
    } catch (err) {
      // a failed prefs write must still answer — explain, don't go silent
      console.error('[telegram-bot] command failed:', err instanceof Error ? err.message : 'db')
      reply = 'I could not save that setting just now (the database blinked). Please try the same command again in a few seconds.'
    }
  } else {
    // ---- routing under the user's control plane (v4.4: the on-device SLM
    // is the brain) ----
    // auto (default): every non-command message falls through to the fast
    // pipeline below — deterministic intents answer instantly (<200 ms), and
    // open-ended asks go to the on-device SLM tier (grounded by RAG over our
    // own database, verified, zero remote quota). nlp: everything stays on
    // the deterministic fast-path. The legacy remote agent below is reached
    // ONLY when the operator disabled the SLM tier via env (AERO_LOCAL_SLM=off)
    // and a provider is configured — never by a user mode.
    if (
      !localSlmEnabled() &&
      aiProviderInfo().provider !== 'none' &&
      routeTelegram(text, settings.brainMode, settings.toolsEnabled) === 'agent'
    ) {
      try {
        const subject = telegramSubject(chat)
        const mem = await loadAgentMemory(subject)
        const result = await runAgentTurn({
          subject,
          userText: text,
          history: mem,
          contextLines: chat.locLabel ? [`Home area: ${chat.locLabel}`] : [],
          callTimeoutMs: 15_000,
          budgetMs: 24_000, // webhook maxDuration is 30 s — degrade BEFORE it
          disableTools: !settings.toolsEnabled,
        })
        if (result.reply?.trim()) {
          reply = result.reply.slice(0, 3800)
          await saveAgentMemory(subject, [
            ...mem,
            { role: 'user', content: text },
            { role: 'assistant', content: reply },
          ])
        }
      } catch (err) {
        // agent unavailable (quota, provider down) — the legacy pipeline below
        // still answers, exactly as it did before the agent existed
        console.error('[telegram-bot] agent turn failed, falling back:', err instanceof Error ? err.message : err)
      }
    }

    if (!reply) {
      // ---- deterministic NLP tool bridge (agentic features on zero quota):
      // unambiguous settings requests execute the SAME agent tools the Gemini
      // loop uses — threshold, alerts, home, brain mode, tools switch, reset.
      if (settings.toolsEnabled) {
        const plan = nlpToolPlan(text)
        if (plan) {
          try {
            const { result } = await executeToolCall(telegramSubject(chat), plan.tool, plan.args)
            reply = nlpToolConfirm(plan, result, detectLanguage(text), 'telegram').slice(0, 3800)
          } catch (err) {
            console.error('[telegram-bot] nlp tool plan failed:', err instanceof Error ? err.message : err)
          }
        }
      }
    }

    if (!reply) {
      // legacy fast pipeline: resolve a place from the message, ground the
      // answer. "here"-style questions ("What's the aqi here", "aqi yahan
      // kaisa hai", see mentionsHomeArea) never geocode — extractPlaceQuery
      // already strips them to null, so they fall straight through to the
      // chat's home area. When NO home area is known anywhere (chat row empty
      // AND the linked account has no saved place) the honest answer is a
      // /location prompt, not a fake network error.
      const placeQuery = extractPlaceQuery(text)
      let place = placeQuery ? await resolvePlace(placeQuery) : null
      if (!place) place = await placeFor(chat, null) // chat home → linked account's saved place
      const noPlace = !place
      let snap: AirSnapshot | null = null
      if (place) snap = await snapshotWithRetry(place)
      if (!snap && place) snap = await staleSnapshotFor(place) // labeled cached copy — better than a capability dump
      reply = await answerNatural(telegramSubject(chat), text, snap, noPlace, settings)
    }
  }

  return { chatId, reply, detail: 'ok' }
}

/**
 * One webhook update → one reply (sent via the Bot API). Never throws;
 * returns what happened for the route's log line.
 */
export async function handleTelegramUpdate(update: TelegramUpdate): Promise<{ handled: boolean; detail?: string }> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!token) return { handled: false, detail: 'bot token missing' }

  const { chatId, reply, detail } = await replyForUpdate(update)
  if (!chatId || !reply) return { handled: false, detail: detail ?? 'no reply' }

  const sent = await sendTelegramText(chatId, reply)
  return { handled: true, detail: sent.ok ? 'replied' : `send failed: ${sent.detail ?? ''}` }
}

/* ------------------------------------------------------------ proactive alerts (scheduler) */

/** IST (UTC+05:30) wall-clock parts — local copy so the bot never imports
 *  the scheduler (which imports this module for the alerts job). */
function istNow(): { weekday: number; minuteOfDay: number } {
  const d = new Date(Date.now() + 330 * 60_000)
  return { weekday: d.getUTCDay(), minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes() }
}

/** Pure + exported for tests: does the next ~3 h forecast cross the chat's limit? */
export function forecastCrossing(snap: AirSnapshot, threshold: number): { hours: number; mean: number } | null {
  // the 3-hour window is sliced in the SNAPSHOT's local wall clock (hourly
  // stamps are local strings; comparing them against UTC epochs shifted the
  // window by 5.5 hours in India)
  const localNow = snap.localTime?.slice(0, 13) ?? hourlyFallbackNow(snap.hourly)
  const horizon = shiftLocalHour(localNow, 3)
  const next3h = snap.hourly.filter(
    (h) => h.aqi != null && h.time.slice(0, 13) > localNow && h.time.slice(0, 13) <= horizon,
  )
  if (next3h.length < 2) return null
  const mean = next3h.reduce((t, h) => t + (h.aqi as number), 0) / next3h.length
  if (mean > threshold && snap.aqi < threshold) {
    return { hours: Math.max(1, next3h.length), mean: Math.round(mean) }
  }
  return null
}

export interface TelegramAlertsSummary {
  chats: number
  evaluated: number
  thresholdAlerts: number
  predictiveAlerts: number
  digests: number
  failed: number
}

/**
 * Scheduled pass over every opted-in Telegram chat: threshold breach,
 * predictive crossing (next ~2-3 h) and the Sunday IST digest. Anti-spam:
 * one alert per chat per 6 h, digest once per ISO week.
 */
export async function runTelegramAlerts(): Promise<TelegramAlertsSummary> {
  const summary: TelegramAlertsSummary = { chats: 0, evaluated: 0, thresholdAlerts: 0, predictiveAlerts: 0, digests: 0, failed: 0 }
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!token) return summary

  let chats: ChatRow[]
  try {
    await ensureSchema()
    const rows = await db.telegramChat.findMany({ where: { alertsEnabled: true } })
    chats = rows.map((r) => ({
      chatId: r.chatId,
      alertsEnabled: r.alertsEnabled,
      threshold: r.threshold,
      locLabel: r.locLabel,
      locLat: r.locLat,
      locLon: r.locLon,
      userId: r.userId,
    }))
  } catch {
    return summary
  }
  summary.chats = chats.length
  if (!chats.length) return summary

  const ist = istNow()
  const isDigestTime = ist.weekday === 0 && ist.minuteOfDay >= 540 // ≥ 09:00 IST Sunday
  const weekKey = (() => {
    const d = new Date()
    const jan1 = new Date(d.getFullYear(), 0, 1)
    const week = Math.ceil(((d.getTime() - jan1.getTime()) / 86_400_000 + jan1.getDay() + 1) / 7)
    return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`
  })()

  for (const chat of chats) {
    if (chat.locLat == null || chat.locLon == null) continue
    summary.evaluated += 1
    try {
      const snap = await snapshotFor({
        lat: chat.locLat,
        lon: chat.locLon,
        label: chat.locLabel ?? 'your location',
        region: '',
      })
      if (!snap) continue

      // 1. threshold breach
      if (snap.aqi >= chat.threshold && !(await cacheSeen(`tg:alert:${chat.chatId}`, ALERT_SPAM_GAP_MS))) {
        const cat = snap.category
        const res = await sendTelegramText(
          chat.chatId,
          [
            `AeroGuard alert — ${snap.label}`,
            `AQI ${snap.aqi} (${cat}) — above your limit of ${chat.threshold}.`,
            snap.dominant ? `Dominant pollutant: ${snap.dominant}.` : '',
            snap.bestWindow ? `Cleanest window ahead: ${snap.bestWindow}.` : '',
            'Cut outdoor time and mask up (N95/FFP2).',
          ].filter(Boolean).join('\n'),
        )
        if (res.ok) summary.thresholdAlerts += 1
        else summary.failed += 1
        continue // one message per pass per chat
      }

      // 2. predictive crossing — "aqi will cross your limit within ~2 hours"
      if (snap.aqi < chat.threshold) {
        const crossing = forecastCrossing(snap, chat.threshold)
        if (crossing && !(await cacheSeen(`tg:predict:${chat.chatId}`, ALERT_SPAM_GAP_MS))) {
          const res = await sendTelegramText(
            chat.chatId,
            [
              `AeroGuard heads-up — ${snap.label}`,
              `AQI is ${snap.aqi} (${snap.category}) now and the model expects ~${crossing.mean} within ${crossing.hours === 1 ? 'about an hour' : `~${crossing.hours} hours`} — past your ${chat.threshold} limit.`,
              'Plan indoor time, or mask up before you head out.',
            ].join('\n'),
          )
          if (res.ok) summary.predictiveAlerts += 1
          else summary.failed += 1
          continue
        }
      }

      // 3. Sunday weekly digest (once per week per chat)
      if (isDigestTime && !(await cacheSeen(`tg:digest:${chat.chatId}:${weekKey}`, 7 * 24 * 60 * 60_000))) {
        const res = await sendTelegramText(
          chat.chatId,
          `${digestSummary(snap)}\n\nTip: /threshold to tune your limit, /alerts off to pause.`,
        )
        if (res.ok) summary.digests += 1
        else summary.failed += 1
      }
    } catch {
      summary.failed += 1
    }
  }
  return summary
}

/** Used by /health + webhook GET — one-line ops status. */
export function telegramStatus(): { token: boolean; webhookSecretMode: 'env' | 'auto'; endpoint: string } {
  return {
    token: telegramBotConfigured(),
    // 'env' — operator-provided TELEGRAM_WEBHOOK_SECRET; 'auto' — a random
    // secret generated once, persisted in the DB and enforced on every delivery
    webhookSecretMode: process.env.TELEGRAM_WEBHOOK_SECRET?.trim() ? 'env' : 'auto',
    endpoint: telegramWebhookEndpoint(),
  }
}
