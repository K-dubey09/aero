/**
 * @module telegram/answer
 * Natural-language answering for non-command Telegram messages (answerNatural):
 * keeps a per-chat in-memory history, builds the grounded context block, gets
 * the deterministic NLP text, then applies the SLM-first policy — the on-device
 * SLM composes/rewrites when allowed and warm (a cold download is allowed only
 * for open-ended asks; the webhook has ~30 s). The exchange is persisted into
 * the shared durable agent memory. Every step degrades gracefully — this
 * module never throws.
 */

import { loadAgentMemory, saveAgentMemory, type AgentSubject } from '../agent'
import { loadAgentSettings } from '../user-settings'
import { nlpReply, classifyIntent, isRewritableIntent } from '../nlp-chat'
import { localBrainTurn } from '../local-brain'
import { localSlmEnabled, slmReady } from '../local-ai'
import { sanitizeUserInput, scrubCrossUserLeak } from '../guardrails'
import { liveDataBlock, type AirSnapshot } from './snapshot'
/** per-chat short memory for multi-turn follow-ups (serverless-ephemeral is fine) */
const HISTORY = new Map<string, Array<{ role: string; content: string }>>()
const HISTORY_MAX = 10

export async function answerNatural(
  subject: AgentSubject,
  rawText: string,
  snap: AirSnapshot | null,
  noPlace = false,
  settings?: Awaited<ReturnType<typeof loadAgentSettings>>,
): Promise<string> {
  const chatId = subject.id
  // INPUT GUARD (v4.11): the Telegram message is sanitised before it reaches
  // the NLP engine, the SLM prompts or the durable memory — the same policy
  // the web chat enforces, so no surface ships an unsanitised turn.
  const guard = sanitizeUserInput(rawText)
  const text = guard.text
  const history = HISTORY.get(chatId) ?? []
  history.push({ role: 'user', content: text })
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX)

  let reply = ''
  if (!reply) {
    const nlpCtx = snap ? {
      location: snap.label,
      aqi: snap.aqi,
      category: snap.category,
      dominant: snap.dominant ?? undefined,
      trend: snap.trend,
      bestWindow: snap.bestWindow,
      weather: snap.weather,
      dispersion: snap.dispersion,
      alerts: subject.telegramChat
        ? { enabled: subject.telegramChat.alertsEnabled, threshold: subject.telegramChat.threshold, home: subject.telegramChat.locLabel }
        : undefined,
      brainMode: settings?.brainMode,
      toolsEnabled: settings?.toolsEnabled,
      surface: 'telegram' as const,
    } : (noPlace ? { noLocation: true, brainMode: settings?.brainMode, toolsEnabled: settings?.toolsEnabled, surface: 'telegram' as const } : {
      brainMode: settings?.brainMode,
      toolsEnabled: settings?.toolsEnabled,
      surface: 'telegram' as const,
    })
    const nlpText = nlpReply(history, nlpCtx)

    // v4.4 SLM-first (same policy as the web chat): data/knowledge intents
    // build their verified text here and the on-device SLM composes the final
    // reply from it; open-ended / off-topic questions go straight to the tier.
    // Telegram nuance: the webhook has ~30 s, so a REWRITE only happens when
    // the SLM session is already warm on this instance — a cold download is
    // allowed only for open-ended asks where the SLM is the only brain. Either
    // way localBrainTurn prewarms in the background, so the next turn is warm.
    const intent = text ? classifyIntent(text) : null
    const rewriteable = isRewritableIntent(intent) && Boolean(nlpText) && slmReady()
    const openEnded = !nlpText || intent === 'off_topic'
    if ((rewriteable || openEnded) && localSlmEnabled()) {
      try {
        const local = await localBrainTurn({
          subject,
          question: text,
          history: history.slice(0, -1),
          facts: snap ? liveDataBlock(snap).split('\n').map((l) => l.trim()).filter(Boolean) : [],
          toolsEnabled: settings?.toolsEnabled ?? true,
          surface: 'telegram',
          budgetMs: 14_000,
          preferredTemplate: rewriteable ? (nlpText ?? undefined) : undefined,
          // a linked account's own private cluster is retrievable; unlinked
          // chats (userId null) retrieve public chunks only
          ownerUid: subject.userId,
        })
        if (local?.text) reply = local.text
      } catch (err) {
        console.warn('[telegram-bot] local brain failed:', err instanceof Error ? err.message : err)
      }
    }

    if (!reply) {
      reply = nlpText || 'Ask me about air quality — "aqi in Ghaziabad", "kya mask pehnu", "forecast for tomorrow", "alerts on". Or send /settings to see what I can do.'
    }
  }
  history.push({ role: 'assistant', content: reply })
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX)
  HISTORY.set(chatId, history)

  // persist the exchange into the SHARED durable agent memory so later agent
  // turns (and mode switches) keep the thread across cold starts
  try {
    const mem = await loadAgentMemory(subject)
    await saveAgentMemory(subject, [
      ...mem,
      { role: 'user', content: text },
      { role: 'assistant', content: reply },
    ])
  } catch { /* memory is best-effort */ }

  // OUTPUT GUARD: cross-user identifiers never reach the chat, on any surface
  return scrubCrossUserLeak(reply).slice(0, 3800)
}
