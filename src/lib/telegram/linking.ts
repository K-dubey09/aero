/**
 * @module telegram/linking
 * "Connect Telegram" — binds a chat to an AeroGuard account. The web app
 * mints a one-time deep-link code (createTelegramLinkCode); the webhook
 * consumes it (consumeTelegramLinkCode), releasing any previous binding,
 * seeding the home area from the account's saved place and switching alerts
 * on. unlinkAccountTelegram/linkedChatFor back the app's sync view; alert
 * channel rows are stored encrypted. Best-effort housekeeping throughout.
 */

import { db, ensureSchema } from '../db'
import { sendTelegramText } from '../messaging'
import { decryptField, encryptField } from '../crypto'
import { randomCode } from './codes'
import { upsertChatMeta } from './chat-state'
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
