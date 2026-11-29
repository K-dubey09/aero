/**
 * AERO Lite — the built-in NLP copilot (v2).
 *
 * When the AI agent is switched off, the provider quota is cooling down, or
 * Google's endpoint is unreachable from the host region, the chat still needs
 * to answer — instantly, on zero quota. This module is a dependency-free
 * natural-language engine:
 *
 *  - language detection   (English / Hinglish / Devanagari, wide marker list)
 *  - intent classification (weighted keyword scoring, 30+ intents)
 *  - context grounding    (every answer quotes the live AQI block)
 *  - multi-turn inheritance (short follow-ups inherit the previous intent)
 *  - deterministic TOOL BRIDGE (nlpToolPlan): free text → the SAME agent tools
 *    the Gemini loop uses (threshold, alerts, home, brain mode, tools switch,
 *    memory reset) — so "agentic features" survive with zero AI quota, on the
 *    web and in Telegram alike. Confirmation text comes from nlpToolConfirm.
 *
 * Deterministic by design: the same question + context yields the same reply,
 * which keeps replies cacheable; phrasing rotates across different questions.
 *
 * This file is the PUBLIC FACADE: implementation lives in src/lib/nlp/*
 * (types, language, intents, context helpers, degraded mode, replies,
 * control-plane replies, tool bridge); here remain only the public
 * re-exports plus the turn-level glue (NlpTurn + nlpReply) and the
 * __internals test hooks. Inputs: chat history + an NlpContext grounded in
 * the live data block. Outputs: reply text ('' when nothing to say). Failure
 * modes: every path is pure and total — worst case an honest degraded or
 * capability answer, never a throw.
 */

export type { NlpMember, NlpContext, NlpLang } from './nlp/types'
export { detectLanguage } from './nlp/lang'
export { isRewritableIntent, classifyIntent } from './nlp/intents'
export type { NlpIntent } from './nlp/intents'
export type { NlpToolPlan } from './nlp/tool-bridge'
export { nlpToolPlan, nlpToolConfirm } from './nlp/tool-bridge'

import { detectLanguage } from './nlp/lang'
import { classifyIntent } from './nlp/intents'
import { replyFor } from './nlp/replies'
import { catOf, worstFor, trendLine, windowLine, maskRec, pick } from './nlp/context'
import type { NlpContext } from './nlp/types'

/* ------------------------------------------------------------ public API */

export interface NlpTurn {
  role: string
  content: string
}

/**
 * Build the fallback reply for a chat turn.
 * `history` = recent conversation (oldest → newest, last item is the new user message).
 */
export function nlpReply(history: NlpTurn[], ctx: NlpContext): string {
  const turns = history.filter((m) => m && typeof m.content === 'string' && m.content.trim())
  const last = turns[turns.length - 1]
  if (!last || last.role !== 'user') return ''

  const prevUser = [...turns].reverse().slice(1).find((m) => m.role === 'user')
  const lang = detectLanguage(last.content)
  const intent = classifyIntent(last.content, prevUser?.content)
  return replyFor(intent, ctx, lang, last.content.trim().toLowerCase())
}

/* test hooks */
export const __internals = { catOf, worstFor, trendLine, windowLine, maskRec, pick }
