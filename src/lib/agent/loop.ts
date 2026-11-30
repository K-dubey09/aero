/**
 * @module agent/loop
 * The bounded agent loop (runAgentTurn): system prompt + context + history →
 * (model turn → tool calls → results → repeat, capped by MAX_TOOL_ROUNDS /
 * MAX_TOOL_CALLS and a wall-clock budget) → final grounded answer. On budget
 * exhaustion it composes an honest deterministic answer from the LAST snapshot
 * actually fetched. Contract: throws only when the PROVIDER layer fails, so
 * each surface can fall back to its NLP engine.
 */

import { aiAgentTurn } from '../ai-provider'
import { functionCallContents, functionResponseContent, type GeminiContent } from '../gemini'
import { AGENT_SYSTEM_PROMPT, AGENT_TOOLS } from './prompt'
import { executeTool, compactResult } from './tools'
import { sanitizeUserInput } from '../guardrails'
import type { AgentAirSnapshot } from './snapshot'
import type { AgentSubject, AgentTurn } from './types'

export interface AgentTurnResult {
  reply: string
  /** how many tool rounds ran (0 = pure conversational answer) */
  hops: number
  /** tool names executed, in order */
  toolsUsed: string[]
  model?: string
}
const MAX_TOOL_ROUNDS = 4
const MAX_TOOL_CALLS = 6
/**
 * When the loop exhausts its tool budget without a final text (a confused
 * model, or a provider that keeps returning calls), compose an honest answer
 * from the LAST live snapshot actually fetched — never a hallucinated one.
 */
function deterministicFromSnapshot(snap: AgentAirSnapshot): string {
  const lines = [
    `${snap.label} — AQI ${snap.aqi} (${snap.category})`,
    snap.dominant ? `Dominant pollutant: ${snap.dominant}` : null,
    `Readings: ${snap.pollutants}`,
    `Weather now: ${snap.weather}`,
    `Trend: ${snap.trend}`,
    snap.bestWindow ? `Cleanest window ahead: ${snap.bestWindow}` : null,
    `Source: ${snap.source}`,
  ].filter(Boolean)
  return lines.join('\n')
}
export interface RunAgentOpts {
  subject: AgentSubject
  userText: string
  /** prior conversation turns (web: client history; telegram: persisted memory) */
  history?: AgentTurn[]
  /** pre-baked grounding lines for the CURRENT dashboard location (web context block) */
  contextLines?: string[]
  /** true when no live data at all is available (honest "no location" handling) */
  noContext?: boolean
  maxTokens?: number
  /** per-model-call timeout (ms) — keep below the route's maxDuration */
  callTimeoutMs?: number
  /** wall-clock budget for the WHOLE turn — the loop degrades honestly before it runs out */
  budgetMs?: number
  /** user switched tools OFF: pure conversation, no tool declarations at all */
  disableTools?: boolean
  onMeta?: (meta: { provider: string; model: string }) => void
}

/**
 * One full agent turn: system + context + history → (tool calls → results →
 * repeat, bounded) → final grounded answer. Never throws upward — callers get
 * a result or an exception they already know how to degrade from; here the
 * contract is: throws only when the PROVIDER layer failed (quota, no key…),
 * letting each surface use its existing NLP fallback.
 */
export async function runAgentTurn(opts: RunAgentOpts): Promise<AgentTurnResult> {
  const { subject, userText: rawUserText, history = [], contextLines = [], noContext = false } = opts
  // INPUT GUARD: the user text is sanitised before it enters the conversation
  // contents (callers may already have done this — idempotent and cheap).
  const userText = sanitizeUserInput(rawUserText).text || rawUserText
  const deadline = Date.now() + (opts.budgetMs ?? 50_000)
  const callTimeout = opts.callTimeoutMs ?? 20_000

  const contextBlock = noContext
    ? 'CONTEXT: No live AQI data was provided. For any place question, call get_air_snapshot. For settings questions call the matching read tool first.'
    : contextLines.length
      ? `CONTEXT — the user's CURRENT dashboard data (already live, no tool call needed for these numbers):\n${contextLines.join('\n')}`
      : 'CONTEXT: The user is on Telegram. Call get_air_snapshot for any place question; use their saved home area only when they say "here"/"yahan" without naming a place.'

  // Tools off (user's control-plane choice): pure conversation. The model is
  // told up front so it never promises a fetch it cannot make.
  const useTools = !opts.disableTools
  let contentsPrefixNote = ''
  if (!useTools) {
    contentsPrefixNote = 'TOOLS ARE DISABLED for this chat by the user. Answer from the CONTEXT block and general air-quality knowledge only; for questions about other places or settings changes, explain that live fetches and writes are switched off and how to re-enable them ("tools on", /tools on on Telegram, the settings row in the web chat panel).'
  }

  const contents: GeminiContent[] = [
    { role: 'user', parts: [{ text: `${contextBlock}${contentsPrefixNote ? `\n\n${contentsPrefixNote}` : ''}` }] },
    ...history.map((t) => ({ role: (t.role === 'user' ? 'user' : 'model') as 'user' | 'model', parts: [{ text: t.content }] })),
    { role: 'user', parts: [{ text: userText }] },
  ]

  let hops = 0
  let callsMade = 0
  const toolsUsed: string[] = []
  let lastSnapshot: AgentAirSnapshot | null = null
  let answeredModel: string | undefined
  let final = ''

  for (;;) {
    // wall-clock guard: serverless routes have a hard maxDuration — degrade
    // into the honest deterministic answer BEFORE the platform kills the call
    if (Date.now() > deadline - 8_000) {
      final =
        lastSnapshot
          ? `${deterministicFromSnapshot(lastSnapshot)}\n\n(That is the live data I pulled this turn — ask a follow-up for anything more.)`
          : 'I could not finish the full analysis within this turn — ask again in a moment and I will pick up where I left.'
      break
    }
    const { text, calls, model } = await aiAgentTurn(AGENT_SYSTEM_PROMPT, contents, {
      tools: useTools ? AGENT_TOOLS : undefined,
      temperature: 0.6,
      maxTokens: opts.maxTokens ?? 2048,
      timeoutMs: callTimeout,
      onMeta: (m) => {
        answeredModel = m.model
        opts.onMeta?.(m)
      },
    })
    if (model) answeredModel = model
    if (text.trim()) {
      final = text.trim()
      break
    }
    if (!calls.length) throw new Error('agent turn produced neither text nor tool calls')
    if (hops >= MAX_TOOL_ROUNDS || callsMade >= MAX_TOOL_CALLS) {
      // budget exhausted — answer honestly from whatever was actually fetched
      final =
        lastSnapshot
          ? `${deterministicFromSnapshot(lastSnapshot)}\n\n(That is the live data I pulled before hitting my tool budget for this turn — ask a follow-up for anything more.)`
          : 'I gathered part of the data but could not finish the analysis this turn — try asking again in a moment.'
      break
    }

    contents.push(functionCallContents(calls))
    for (const call of calls.slice(0, MAX_TOOL_CALLS - callsMade)) {
      const { result, snapshot } = await executeTool(call, subject)
      if (snapshot) lastSnapshot = snapshot
      toolsUsed.push(call.name)
      callsMade += 1
      contents.push(functionResponseContent(call.name, compactResult(result)))
    }
    hops += 1
  }

  return { reply: final, hops, toolsUsed, model: answeredModel }
}
