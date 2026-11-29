/**
 * @module telegram/pipeline
 * The webhook update pipeline: one Telegram update in, one reply out (no
 * sending here — handleTelegramUpdate sends via the Bot API). Order:
 * dedupe by update_id → chat state + control plane → slash commands → (only
 * when the SLM tier is disabled and a provider is configured) the legacy
 * remote agent turn → deterministic NLP tool bridge → grounded NLP/SLM
 * answer. Never throws; every failure degrades to a helpful text reply.
 */

import { sendTelegramText } from '../messaging'
import { aiProviderInfo } from '../ai-provider'
import { routeTelegram, runAgentTurn, executeToolCall, loadAgentMemory, saveAgentMemory } from '../agent'
import { nlpToolPlan, nlpToolConfirm, detectLanguage } from '../nlp-chat'
import { localSlmEnabled, prewarmSlm, prewarmEmbedder } from '../local-ai'
import { loadAgentSettings } from '../user-settings'
import { cacheSeen, chatStateFor, telegramSubject, UPDATE_TTL_MS } from './chat-state'
import { extractPlaceQuery, placeFor, resolvePlace } from './place'
import { snapshotWithRetry, staleSnapshotFor, type AirSnapshot } from './snapshot'
import { answerNatural } from './answer'
import { replyForCommand, helpText } from './commands'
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
