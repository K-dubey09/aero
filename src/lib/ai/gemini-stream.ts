/**
 * @module ai/gemini-stream
 * Gemini streaming for callers plus the word-level delta splitter: one
 * non-streaming generateContent request per candidate (robust from
 * serverless — no fragile SSE leg to Google), then the finished answer is
 * released as smooth word-level chunks. Same candidate chain and typed-error
 * rules as geminiCall, sharing the engine's sticky/cool-off state.
 */

import {
  toGeminiContents,
  extractGeminiText,
  geminiThinkingConfig,
  finishReasonOf,
  MIN_ANSWER_CHARS,
} from '../gemini'
import { acquireGeminiSlot, releaseGeminiSlot, reportGeminiSuccess } from '../ai-quota'
import { geminiKey } from './provider-config'
import {
  GeminiFatalError,
  GeminiModelUnavailableError,
  GeminiQuotaError,
  assertNotStickyFatal,
  clearStickyFatal,
} from './gemini-errors'
import {
  geminiCandidates,
  geminiBody,
  geminiFetch,
  RETRY_ELAPSED_BUDGET_MS,
  noteModelFailure,
  noteModelSuccess,
  setStickyModel,
  isThinkingRejection,
  type GeminiOpts,
} from './gemini-engine'

/**
 * Word-level split used to stream a completed answer to the client smoothly
 * ("streaming, not chunking"): the model call completes in ONE request (no
 * fragile serverless SSE leg to Google), then the text is released in small
 * deltas the browser renders progressively.
 */
export function smoothChunks(text: string, maxWords = 3): string[] {
  const words = text.split(/(\s+)/) // keep whitespace tokens for exact join
  const out: string[] = []
  let buf = ''
  let wordsInBuf = 0
  for (const tok of words) {
    buf += tok
    if (/\S/.test(tok)) wordsInBuf++
    if (wordsInBuf >= maxWords) {
      out.push(buf)
      buf = ''
      wordsInBuf = 0
    }
  }
  if (buf) out.push(buf)
  return out.length ? out : [text]
}
/**
 * Gemini streaming for callers: one non-streaming generateContent request per
 * candidate (empirically far more robust from serverless than an SSE leg,
 * which Google/networks kill mid-answer after a long silent thinking
 * preamble), then the finished answer is yielded as smooth word-level
 * deltas. Falls through model candidates with the same typed-error rules.
 */
export async function* geminiStream(
  system: string | null,
  contents: ReturnType<typeof toGeminiContents>['contents'],
  opts: GeminiOpts,
): AsyncGenerator<string> {
  const key = geminiKey()
  if (!key) throw new Error('Gemini key missing')
  assertNotStickyFatal() // zero-I/O fail-fast while a fatal verdict is sticky
  await acquireGeminiSlot() // process-wide pacing gate
  try {
    const candidates = await geminiCandidates(key)

    let lastErr: Error | null = null
    for (const model of candidates) {
      const thinking = geminiThinkingConfig(model)
      const variants = thinking ? [true, false] : [false]
      for (const withThinking of variants) {
        const attemptStart = Date.now()
        try {
          const body = geminiBody(model, system, contents, opts, withThinking)
          const json = await geminiFetch(model, 'generateContent', body, key, AbortSignal.timeout(55_000))
          const text = extractGeminiText(json)
          if (!text.trim()) {
            noteModelFailure(model)
            lastErr = new Error(`Gemini returned an empty completion from ${model}`)
            if (withThinking) continue
            break
          }
          // thinking spent the budget before the answer started — this
          // candidate's cap is unusable, retry without thinking / next model
          if (finishReasonOf(json) === 'MAX_TOKENS' && text.trim().length < MIN_ANSWER_CHARS) {
            noteModelFailure(model)
            lastErr = new Error(`Gemini hit the token cap during thinking on ${model} — answer never started`)
            if (withThinking) continue
            break
          }
          setStickyModel(model)
          noteModelSuccess(model)
          clearStickyFatal() // a success proves the earlier fatal verdict is stale
          reportGeminiSuccess() // clears any transient quota cooldown
          // report the model that ACTUALLY answered (a pinned model may have
          // 404'd and the chain skipped — the UI chip should correct itself)
          opts.onMeta?.({ provider: 'gemini', model })
          yield* smoothChunks(text)
          return
        } catch (err) {
          // this candidate is unusable — fall through to the next one
          if (err instanceof GeminiModelUnavailableError || err instanceof GeminiQuotaError) {
            // 404/retired counts against the model; per-minute quota does not
            if (err instanceof GeminiModelUnavailableError) noteModelFailure(model)
            lastErr = err
            break
          }
          if (withThinking && isThinkingRejection(err)) {
            lastErr = err instanceof Error ? err : new Error(String(err))
            continue // same model, no thinking config
          }
          // fatal (bad key, region block, disabled API) — no candidate can fix it
          if (err instanceof GeminiFatalError) throw err
          // fast transient failures (killed body, reset connection) — the next
          // candidate can still deliver a full answer within the time budget
          if (Date.now() - attemptStart < Math.min(RETRY_ELAPSED_BUDGET_MS, 27_500)) {
            noteModelFailure(model)
            lastErr = err instanceof Error ? err : new Error(String(err))
            break
          }
          noteModelFailure(model) // slow failure — strike the model too, then surface
          throw err // slow transient / unknown — surface immediately
        }
      }
    }
    if (lastErr instanceof GeminiQuotaError) {
      throw new Error('Gemini quota is exhausted on every candidate model — wait a minute (free-tier RPM) or raise the limits.')
    }
    throw lastErr ?? new Error('No usable Gemini model for streaming')
  } finally {
    releaseGeminiSlot()
  }
}
