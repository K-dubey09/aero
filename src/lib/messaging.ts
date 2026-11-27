/**
 * Alert delivery channels beyond the browser — the fallback when the PWA
 * push cannot reach anyone (browser closed, no subscribed device, or the
 * push service rejected every endpoint).
 *
 * Telegram is the supported external channel (free-tier friendly):
 * a bot token from @BotFather + the family chat id. TELEGRAM_BOT_TOKEN +
 * TELEGRAM_CHAT_ID cover the whole deployment; per-account targets are
 * stored (encrypted) in the AlertChannel table via /api/channels.
 *
 * The adapter is a silent no-op while its credentials are missing, and a
 * network failure never breaks the alert pipeline — Web Push remains the
 * primary channel.
 */

export type ChannelKind = 'telegram'

export interface ChannelTarget {
  kind: ChannelKind
  /** decrypted Telegram chat id */
  target: string
}

export interface ChannelSendResult {
  kind: ChannelKind
  ok: boolean
  detail?: string
}

/* ------------------------------------------------------------- pure helpers */

/** Message formatting shared by every channel (plain text, no markdown). */
export function formatChannelMessage(title: string, body: string): string {
  return `${title}\n${body}\n\n— AeroGuard air-quality command center`
}

/** Telegram env wiring present? (deployment-wide default chat) */
export function telegramEnvConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID)
}

/** Any fallback channel exists for this account? (pure check over targets) */
export function hasChannelTargets(targets: ChannelTarget[]): boolean {
  return targets.length > 0
}

/* ------------------------------------------------------------- adapter */

async function sendTelegram(token: string, chatId: string, text: string): Promise<ChannelSendResult> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 120)
      return { kind: 'telegram', ok: false, detail: `Telegram API ${res.status}${detail ? `: ${detail}` : ''}` }
    }
    return { kind: 'telegram', ok: true }
  } catch (err) {
    return { kind: 'telegram', ok: false, detail: err instanceof Error ? err.message : 'Telegram send failed' }
  }
}

/**
 * Raw Telegram text send — the bot engine's transport. Plain text, UTF-8,
 * split at Telegram's 4096-character ceiling. Never throws.
 */
export async function sendTelegramText(chatId: string, text: string): Promise<ChannelSendResult> {
  // dry-run visibility: local tests and token-less deployments still see
  // exactly what the bot WOULD have sent (the full pipeline runs for real)
  if (process.env.TELEGRAM_DRY_RUN === '1') {
    console.log(`[telegram:dry-run] → chat ${chatId}: ${text.slice(0, 400).replace(/\n/g, ' | ')}`)
    return { kind: 'telegram', ok: true, detail: 'dry-run' }
  }
  const token = process.env.TELEGRAM_BOT_TOKEN
  if (!token) return { kind: 'telegram', ok: false, detail: 'TELEGRAM_BOT_TOKEN missing' }
  const chunks = text.length <= 4000 ? [text] : (text.match(/[\s\S]{1,4000}(?!\s)|[\s\S]{1,4000}/g) ?? [text])
  let last: ChannelSendResult = { kind: 'telegram', ok: false, detail: 'nothing to send' }
  for (const chunk of chunks) {
    last = await sendTelegram(token, chatId, chunk)
    if (!last.ok) return last
  }
  return last
}

/**
 * Deliver one message through every configured route:
 *   1. the deployment-wide Telegram chat (env)
 *   2. the account's stored channels (AlertChannel rows — per-user targets)
 * Deduplicates identical (kind, target) pairs; failures are reported, never thrown.
 */
export async function deliverToChannels(
  title: string,
  body: string,
  accountTargets: ChannelTarget[] = [],
): Promise<ChannelSendResult[]> {
  const text = formatChannelMessage(title, body)
  const results: ChannelSendResult[] = []
  const attempted = new Set<string>()

  const run = async (t: ChannelTarget): Promise<void> => {
    const dedupe = `${t.kind}:${t.target}`
    if (attempted.has(dedupe)) return
    attempted.add(dedupe)
    if (t.kind !== 'telegram') return // only Telegram is supported today
    const token = process.env.TELEGRAM_BOT_TOKEN
    if (!token) {
      results.push({ kind: 'telegram', ok: false, detail: 'TELEGRAM_BOT_TOKEN missing' })
      return
    }
    results.push(await sendTelegram(token, t.target, text))
  }

  // 1: deployment-wide default chat
  if (telegramEnvConfigured()) {
    await run({ kind: 'telegram', target: process.env.TELEGRAM_CHAT_ID as string })
  }

  // 2: the account's own channels
  for (const t of accountTargets) {
    await run(t)
  }

  return results
}
