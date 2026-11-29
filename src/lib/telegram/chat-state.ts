/**
 * @module telegram/chat-state
 * Per-chat state for the Telegram bot: webhook-retry dedupe via the DataCache
 * table (cacheSeen), upsert of the TelegramChat row on every message, and the
 * mapping from a chat row to the AgentSubject used by tool calls and the
 * settings store. Inputs: chat id / Telegram profile, DataCache + TelegramChat
 * rows. Failure mode: a DB hiccup never blocks an answer — callers get
 * sensible defaults (alerts off, threshold 200) instead of silence.
 */

import { db, ensureSchema } from '../db'
import type { AgentSubject } from '../agent'
/* ------------------------------------------------------------ DataCache helpers */

export const UPDATE_TTL_MS = 24 * 60 * 60_000
export const ALERT_SPAM_GAP_MS = 6 * 60 * 60_000

export async function cacheSeen(key: string, ttlMs: number): Promise<boolean> {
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

export interface ChatRow {
  chatId: string
  alertsEnabled: boolean
  threshold: number
  locLabel: string | null
  locLat: number | null
  locLon: number | null
  /** linked AeroGuard account ("Connect Telegram") — enables the saved-home fallback */
  userId: string | null
}

export async function upsertChatMeta(chatId: string, username?: string, firstName?: string): Promise<ChatRow> {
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
export function telegramSubject(chat: ChatRow): AgentSubject {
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

export async function chatStateFor(chatId: string, username?: string, firstName?: string): Promise<ChatRow> {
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
