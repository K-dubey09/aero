/**
 * @module agent/types
 * Identity + conversation types shared by every agent sub-module: the
 * AgentSubject (WHO is talking — web account or Telegram chat, with the chat's
 * current alert prefs) and the AgentTurn shape of persisted conversation
 * memory. Pure data — no behavior, no dependencies.
 */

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
