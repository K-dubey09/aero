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
 * works. Every incoming update is deduplicated by update_id, upserted as a
 * TelegramChat row (alert prefs live here) and routed — slash commands run
 * instantly; anything else goes through the SAME pipeline as the in-app chat:
 * the on-device SLM first, the AERO Lite NLP engine as fallback, every answer
 * grounded in the live data block.
 *
 * Proactive messages ride the scheduler job `telegram-alerts`: threshold
 * breach, predictive crossing and the Sunday IST weekly digest.
 *
 * Secrets: TELEGRAM_BOT_TOKEN (env) + a webhook secret — TELEGRAM_WEBHOOK_SECRET
 * (env) when the operator sets one, otherwise a random secret generated once
 * and persisted in the database (zero manual setup). Chats are identified by
 * Telegram chat id — no accounts needed.
 *
 * This file is the PUBLIC FACADE: it re-exports the implementation modules
 * under src/lib/telegram/ so all existing imports (app code and tests) keep
 * working unchanged. Key inputs: Telegram updates, TELEGRAM_* and VERCEL_* env vars,
 * the Setting/TelegramChat/TelegramLink/DataCache tables. Key outputs: reply
 * texts, sent messages, scheduler alert summaries. Failure modes: every path
 * degrades (cached/stale data, default prefs, honest "try again" texts) — the
 * pipeline and the alerts pass never throw.
 */

export {
  appBaseUrl,
  telegramWebhookEndpoint,
  telegramBotConfigured,
  webhookSecretValue,
  webhookSecretMatches,
  ensureTelegramWebhook,
  telegramBotUsername,
  telegramStatus,
} from './telegram/webhook'

export {
  createTelegramLinkCode,
  consumeTelegramLinkCode,
  unlinkAccountTelegram,
  linkedChatFor,
} from './telegram/linking'
export type { LinkedChatInfo, LinkConsumeReason, LinkConsumeResult } from './telegram/linking'

export { mentionsHomeArea, extractPlaceQuery, resolvePlace } from './telegram/place'
export type { ResolvedPlace } from './telegram/place'

export type { AirSnapshot } from './telegram/snapshot'

export { modeFromArg } from './telegram/commands'

export { replyForUpdate, handleTelegramUpdate } from './telegram/pipeline'
export type { TelegramMessage, TelegramUpdate } from './telegram/pipeline'

export { forecastCrossing, runTelegramAlerts } from './telegram/alerts'
export type { TelegramAlertsSummary } from './telegram/alerts'
