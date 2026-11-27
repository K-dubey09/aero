import { NextRequest } from 'next/server'
import {
  handleTelegramUpdate, ensureTelegramWebhook, telegramStatus,
  telegramBotConfigured, webhookSecretValue, webhookSecretMatches,
  type TelegramUpdate,
} from '@/lib/telegram-bot'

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
 * in the database and registered with Telegram — zero manual setup. If the
 * database is unreachable and no secret is known, validation degrades to
 * allow-through so the bot never locks itself out (the update dedupe +
 * per-command writes still bound abuse).
 *
 * Always answers 200 (errors are reported in the body) — a 5xx would make
 * Telegram retry-storm, and the update dedupe already handles retries.
 *
 * GET: ops status (no secrets) — also (re)asserts the webhook registration
 * once a day, which makes a deployment self-healing with zero manual setup.
 */
export async function POST(req: NextRequest) {
  if (!telegramBotConfigured()) {
    return Response.json({ ok: false, error: 'bot not configured (TELEGRAM_BOT_TOKEN missing)' }, { status: 200 })
  }

  const expected = await webhookSecretValue()
  const received = req.headers.get('x-telegram-bot-api-secret-token')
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
    return Response.json({ ok: true, ...result })
  } catch (err) {
    // never throw — Telegram must not retry-storm on a single bad update
    console.error('[telegram-webhook] update failed:', err instanceof Error ? err.message : err)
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
