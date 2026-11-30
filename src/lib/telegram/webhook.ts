/**
 * @module telegram/webhook
 * Webhook configuration and registration for the Telegram bot: resolves the
 * public base URL (env overrides → request origin → Vercel injection), keeps
 * the webhook registered (idempotent, refreshed daily) and manages the
 * delivery secret (TELEGRAM_WEBHOOK_SECRET env or an auto-generated value
 * persisted in the Setting table). Inputs: TELEGRAM_* and VERCEL_* env, the db.
 * Outputs: endpoint/secret consumed by the webhook route, /health and the
 * scheduler. Failure mode: never throws — a Telegram or DB outage only
 * degrades registration; webhook auth fails closed without a secret.
 */

import { db, ensureSchema } from '../db'
import { CODE_ALPHABET } from './codes'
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
 *   4. APP_URL — the operator-set deployment base (the same name the ops
 *      fire-drill workflow uses; set in Vercel when auto-detection or the
 *      preview default should be pinned to the production domain)
 *   5. NEXT_PUBLIC_APP_URL — self-hosted override
 *   6. the production deployment (last-resort constant)
 */
export function appBaseUrl(originOverride?: string): string {
  const explicit = process.env.TELEGRAM_WEBHOOK_URL?.trim()
  if (explicit) return explicit.replace(/\/+$/, '')
  if (originOverride && /^https?:\/\//i.test(originOverride)) {
    return originOverride.replace(/\/+$/, '')
  }
  const fromVercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() ||
    process.env.VERCEL_URL?.trim() ||
    process.env.APP_URL?.trim() ||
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
