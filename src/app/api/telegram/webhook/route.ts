import { NextRequest } from 'next/server'
import {
  handleTelegramUpdate, ensureTelegramWebhook, telegramStatus,
  telegramBotConfigured, webhookSecretValue, webhookSecretMatches,
  type TelegramUpdate,
} from '@/lib/telegram-bot'
import { requestId as reqId, logEvent } from '@/lib/obs'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

/**
 * Telegram webhook — the bot's ONLY inbound surface.
 *
 * POST: one Telegram update in, one grounded reply out. Every delivery is
 * authenticated: Telegram echoes back the secret_token the webhook was
 * registered with in the X-Telegram-Bot-Api-Secret-Token header, and this
 * route verifies it (timing-safe) — random internet POSTs can never drive
 * the bot or burn AI quota. The secret is TELEGRAM_WEBHOOK_SECRET (env) when
 * the operator sets one, otherwise one is generated automatically, persisted
 * in the database and registered with Telegram — zero manual setup.
 *
 * FAIL-CLOSED (P0): if the expected secret cannot be determined (database
 * outage with no env override), authentication CANNOT happen — the route
 * answers 503 and Telegram retries later, instead of validating the update
 * with no authentication. Missing verification material never means "accept".
 *
 * Almost always answers 200 (errors are reported in the body) — a 5xx would
 * make Telegram retry-storm, and the update dedupe already handles retries.
 * The two deliberate exceptions: 401 (wrong secret) and 503 (secret could
 * not be resolved — fail-closed; Telegram retries once the DB is back).
 *
 * GET: ops status (no secrets) — also (re)asserts the webhook registration
 * once a day, which makes a deployment self-healing with zero manual setup.
 */
export async function POST(req: NextRequest) {
  const rid = reqId(req)
  const t0 = Date.now()
  if (!telegramBotConfigured()) {
    return Response.json({ ok: false, error: 'bot not configured (TELEGRAM_BOT_TOKEN missing)' }, { status: 200 })
  }

  const expected = await webhookSecretValue()
  const received = req.headers.get('x-telegram-bot-api-secret-token')
  if (!expected) {
    // fail closed: without the expected secret there is nothing to verify
    // against — a DB outage must not switch authentication off
    return Response.json(
      { ok: false, error: 'webhook authentication unavailable — secret could not be resolved' },
      { status: 503 },
    )
  }
  if (!webhookSecretMatches(expected, received)) {
    return Response.json({ ok: false, error: 'invalid secret' }, { status: 401 })
  }

  let update: TelegramUpdate
  try {
    update = (await req.json()) as TelegramUpdate
  } catch {
    return Response.json({ ok: false, error: 'invalid body' }, { status: 200 })
  }

  try {
    const result = await handleTelegramUpdate(update)
    logEvent('request', rid, {
      route: '/api/telegram/webhook',
      durationMs: Date.now() - t0,
      handled: result?.handled ?? null,
      updateId: typeof update?.update_id === 'number' ? update.update_id : null,
    })
    return Response.json({ ok: true, ...result })
  } catch (err) {
    // never throw — Telegram must not retry-storm on a single bad update
    logEvent('error', rid, {
      route: '/api/telegram/webhook',
      durationMs: Date.now() - t0,
      updateId: typeof update?.update_id === 'number' ? update.update_id : null,
      detail: err instanceof Error ? err.message.slice(0, 160) : 'update processing failed',
    })
    return Response.json({ ok: false, error: 'update processing failed' }, { status: 200 })
  }
}

export async function GET() {
  const status = telegramStatus()
  if (status.token) {
    const reg = await ensureTelegramWebhook().catch((e) => ({ ok: false, detail: String(e) }))
    return Response.json({ ok: true, ...status, webhook: reg })
  }
  return Response.json({ ok: true, ...status, note: 'set TELEGRAM_BOT_TOKEN to activate the bot' })
}
