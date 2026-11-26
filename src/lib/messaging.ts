/**
 * Alert delivery channels beyond the browser — the fallback when the PWA
 * push cannot reach anyone (browser closed, no subscribed device, or the
 * push service rejected every endpoint).
 *
 * Two opt-in channels, both free-tier friendly:
 *
 *   Telegram       — a bot token from @BotFather + the family chat id.
 *                    TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID cover the whole
 *                    deployment; per-account targets are stored (encrypted)
 *                    in the AlertChannel table via /api/channels.
 *
 *   WhatsApp Cloud — a Meta WhatsApp Cloud API permanent token + phone
 *                    number id. WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID
 *                    configure the deployment; recipients come from the
 *                    AlertChannel table (or WHATSAPP_RECIPIENT for a single
 *                    deployment-wide number).
 *
 * Every adapter is a silent no-op while its credentials are missing, and a
 * network failure never breaks the alert pipeline — Web Push remains the
 * primary channel.
 */

export type ChannelKind = 'telegram' | 'whatsapp'

export interface ChannelTarget {
  kind: ChannelKind
  /** decrypted chat id (Telegram) or phone number with country code (WhatsApp) */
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

/** WhatsApp Cloud env wiring present? */
export function whatsappEnvConfigured(): boolean {
  return Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID)
}

/** Any fallback channel exists for this account? (pure check over targets) */
export function hasChannelTargets(targets: ChannelTarget[]): boolean {
  return targets.length > 0
}

/* ------------------------------------------------------------- adapters */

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

async function sendWhatsApp(token: string, phoneId: string, to: string, text: string): Promise<ChannelSendResult> {
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: false, body: text },
      }),
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 120)
      return { kind: 'whatsapp', ok: false, detail: `WhatsApp API ${res.status}${detail ? `: ${detail}` : ''}` }
    }
    return { kind: 'whatsapp', ok: true }
  } catch (err) {
    return { kind: 'whatsapp', ok: false, detail: err instanceof Error ? err.message : 'WhatsApp send failed' }
  }
}

/**
 * Deliver one message through every configured route:
 *   1. the deployment-wide Telegram chat (env)
 *   2. the deployment-wide WhatsApp number (env)
 *   3. the account's stored channels (AlertChannel rows — per-user targets)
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
    if (t.kind === 'telegram') {
      const token = process.env.TELEGRAM_BOT_TOKEN
      if (!token) {
        results.push({ kind: 'telegram', ok: false, detail: 'TELEGRAM_BOT_TOKEN missing' })
        return
      }
      results.push(await sendTelegram(token, t.target, text))
    } else {
      const token = process.env.WHATSAPP_TOKEN
      const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID
      if (!token || !phoneId) {
        results.push({ kind: 'whatsapp', ok: false, detail: 'WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID missing' })
        return
      }
      results.push(await sendWhatsApp(token, phoneId, t.target, text))
    }
  }

  // 1 + 2: deployment-wide defaults
  if (telegramEnvConfigured()) {
    await run({ kind: 'telegram', target: process.env.TELEGRAM_CHAT_ID as string })
  }
  if (whatsappEnvConfigured()) {
    const globalTarget = process.env.WHATSAPP_RECIPIENT
    if (globalTarget) await run({ kind: 'whatsapp', target: globalTarget })
  }

  // 3: the account's own channels
  for (const t of accountTargets) {
    await run(t)
  }

  return results
}
