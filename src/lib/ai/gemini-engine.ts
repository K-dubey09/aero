/**
 * @module ai/gemini-engine
 * The native Gemini call engine: model negotiation (pinned → ListModels
 * discovery, ranked and cached → static chain), sticky winner + cool-off for
 * models that die mid-answer, request-body building (thinking config, safety,
 * tool declarations) and geminiCall — the candidate-walking generateContent
 * call with typed-failure fallback and one thinking-config retry. Also owns
 * the negotiation state and its test reset hook.
 */

import {
  toGeminiContents,
  extractGeminiCalls,
  extractGeminiText,
  geminiThinkingConfig,
  rankGeminiModels,
  finishReasonOf,
  MIN_ANSWER_CHARS,
  type GeminiFunctionCall,
} from '../gemini'
import {
  acquireGeminiSlot,
  releaseGeminiSlot,
  reportGeminiFailure,
  reportGeminiSuccess,
} from '../ai-quota'
import {
  geminiKey,
  geminiBase,
  explicitGeminiModel,
  geminiModel,
  GEMINI_STATIC_CHAIN,
  type ProviderKind,
} from './provider-config'
import {
  GeminiFatalError,
  GeminiModelUnavailableError,
  GeminiQuotaError,
  assertNotStickyFatal,
  clearStickyFatal,
  resetFatalState,
  typedGeminiFailure,
} from './gemini-errors'

/* ------------------------------------------------------------------ Gemini */

const GEMINI_SAFETY = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
].map((category) => ({ category, threshold: 'BLOCK_ONLY_HIGH' }))

/**
 * Model negotiation:
 *  - pinned (GEMINI_MODEL / AI_MODEL) always first
 *  - then the ListModels discovery result (ranked best-first, 30-min cache)
 *  - then the static chain
 * The first model that answers becomes "sticky" for the process lifetime, so
 * after warm-up every call goes straight to a known-good model and retired
 * model names cost nothing.
 */
const DISCOVERY_TTL_MS = 30 * 60_000
const DISCOVERY_FAIL_TTL_MS = 5 * 60_000
/**
 * A candidate attempt may hand over to the next candidate only while it
 * failed FAST (below this elapsed budget). Slow failures (a 55 s hang) have
 * already consumed the function's time — retrying would blow maxDuration.
 */
export const RETRY_ELAPSED_BUDGET_MS = 20_000
/**
 * Models that recently died mid-answer / hung are cooled off for this long —
 * the next calls skip straight to a model that works instead of re-burning
 * latency and quota on the same dead path.
 */
const MODEL_COOLOFF_MS = 30 * 60_000
let discovery: { models: string[]; at: number } | null = null
let stickyModel: string | null = null
const modelCooloffUntil = new Map<string, number>()
/** consecutive incomplete failures per model (2 strikes → cool-off) */
const modelFailStrikes = new Map<string, number>()

export function noteModelFailure(model: string): void {
  const strikes = (modelFailStrikes.get(model) ?? 0) + 1
  modelFailStrikes.set(model, strikes)
  if (strikes >= 2) {
    modelCooloffUntil.set(model, Date.now() + MODEL_COOLOFF_MS)
  }
}

export function noteModelSuccess(model: string): void {
  modelFailStrikes.delete(model)
  modelCooloffUntil.delete(model)
}

function isCoolingOff(model: string): boolean {
  const until = modelCooloffUntil.get(model)
  if (until == null) return false
  if (Date.now() > until) {
    modelCooloffUntil.delete(model)
    return false
  }
  return true
}

async function discoverGeminiModels(key: string): Promise<string[]> {
  if (discovery) {
    const ttl = discovery.models.length ? DISCOVERY_TTL_MS : DISCOVERY_FAIL_TTL_MS
    if (Date.now() - discovery.at < ttl) return discovery.models
  }
  try {
    const res = await fetch(`${geminiBase()}/models?pageSize=1000`, {
      headers: { 'x-goog-api-key': key },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      reportGeminiFailure(res.status, body) // geo-block / quota feedback to the governor
      throw new Error(`ListModels failed (${res.status})`)
    }
    const json = (await res.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>
    }
    const names = (json.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
      .map((m) => (m.name ?? '').replace(/^models\//, ''))
    discovery = { models: rankGeminiModels(names), at: Date.now() }
  } catch {
    // unreachable endpoint — cache the failure briefly so we don't hammer it
    discovery = { models: [], at: Date.now() }
  }
  return discovery.models
}

export async function geminiCandidates(key: string): Promise<string[]> {
  const pinned = explicitGeminiModel()
  const discovered = pinned ? [] : await discoverGeminiModels(key)
  const chain = [...new Set([stickyModel, pinned, ...discovered, ...GEMINI_STATIC_CHAIN])].filter(
    (m): m is string => Boolean(m),
  )
  // models that recently died mid-answer are skipped (a pinned model is
  // always honoured — the operator explicitly asked for it)
  return chain.filter((m) => m === pinned || !isCoolingOff(m)).slice(0, 8)
}

/**
 * The model the next call will most likely use (sticky → pinned → best
 * discovered → preferred default). Used for the UI model chip; returns ''
 * when Gemini is not configured.
 */
export async function resolvedGeminiModel(): Promise<string> {
  const key = geminiKey()
  if (!key) return ''
  if (stickyModel) return stickyModel
  const candidates = await geminiCandidates(key)
  return candidates[0] ?? geminiModel()
}

export interface GeminiOpts {
  maxTokens?: number
  temperature?: number
  json?: boolean
  /** Gemini function declarations — enables tool-calling turns (agent loop) */
  tools?: Array<Record<string, unknown>>
  /** fires once per completed attempt — the LAST call names the model that actually answered */
  onMeta?: (meta: { provider: ProviderKind; model: string }) => void
}

export function geminiBody(
  model: string,
  system: string | null,
  contents: ReturnType<typeof toGeminiContents>['contents'],
  opts: GeminiOpts,
  withThinking: boolean,
) {
  const generationConfig: Record<string, unknown> = {
    temperature: opts.temperature ?? 0.7,
    // Thinking models spend from this same budget on reasoning before the
    // answer starts — a small cap makes replies die after 1-2 words. 2048
    // leaves room for thinking plus a full answer on every plan.
    maxOutputTokens: opts.maxTokens ?? 2048,
  }
  if (opts.json) generationConfig.responseMimeType = 'application/json'
  const thinking = withThinking ? geminiThinkingConfig(model) : null
  if (thinking) generationConfig.thinkingConfig = thinking
  const body: Record<string, unknown> = { contents, generationConfig, safetySettings: GEMINI_SAFETY }
  if (system) body.systemInstruction = { parts: [{ text: system }] }
  // tool declarations turn this into a function-calling turn — the model may
  // answer with functionCall parts instead of text (the agent loop continues)
  if (opts.tools?.length) body.tools = [{ functionDeclarations: opts.tools }]
  return body
}
/** Clears sticky model/discovery/fatal state (test hook). */
export function setStickyModel(model: string): void {
  stickyModel = model
}

export function __resetGeminiState() {
  stickyModel = null
  discovery = null
  resetFatalState()
  modelCooloffUntil.clear()
  modelFailStrikes.clear()
}
/** Never echo the API key back inside an error message. */
function scrubKey(text: string): string {
  const key = geminiKey()
  return key ? text.split(key).join('***') : text
}

/** One REST call; throws typed errors the caller can branch on. */
export async function geminiFetch(model: string, action: string, body: unknown, key: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(`${geminiBase()}/models/${encodeURIComponent(model)}:${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    // keep enough of the body for the classifier to see Google's quotaId
    const detail = scrubKey(await res.text().catch(() => '')).slice(0, 2000)
    reportGeminiFailure(res.status, detail) // 429 → cooldown · region block → sticky flag
    throw typedGeminiFailure(res.status, detail)
  }
  return res.json()
}

export function isThinkingRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /thinking|thinkingBudget|thinkingLevel|thinking_level/i.test(msg)
}

/**
 * Gemini call with automatic model fallback and a thinking-config retry.
 * Candidate order: sticky → pinned → discovered → static chain.
 */
export async function geminiCall(
  system: string | null,
  contents: ReturnType<typeof toGeminiContents>['contents'],
  opts: GeminiOpts,
  timeoutMs: number,
): Promise<{ text: string; calls: GeminiFunctionCall[]; model: string }> {
  const key = geminiKey()
  if (!key) throw new Error('Gemini key missing')
  assertNotStickyFatal() // zero-I/O fail-fast while a fatal verdict is sticky
  await acquireGeminiSlot() // process-wide pacing gate (serialised, min-gap, cooldown-aware)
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
          const json = await geminiFetch(model, 'generateContent', body, key, AbortSignal.timeout(timeoutMs))
          // a function-calling turn can end with tool invocations INSTEAD of text —
          // that is a success (the caller runs the tools and continues the loop)
          const calls = extractGeminiCalls(json)
          if (calls.length) {
            stickyModel = model
            noteModelSuccess(model)
            clearStickyFatal()
            reportGeminiSuccess()
            return { text: '', calls, model }
          }
          const text = extractGeminiText(json)
          if (text.trim()) {
            // thinking spent the budget before the answer started — this
            // candidate's cap is unusable, retry without thinking / next model
            if (finishReasonOf(json) === 'MAX_TOKENS' && text.trim().length < MIN_ANSWER_CHARS) {
              noteModelFailure(model)
              lastErr = new Error(`Gemini hit the token cap during thinking on ${model} — answer never started`)
              if (withThinking) continue
              break
            }
            stickyModel = model
            noteModelSuccess(model)
            clearStickyFatal() // a success proves the earlier fatal verdict is stale
            reportGeminiSuccess() // clears any transient quota cooldown
            return { text, calls: [], model }
          }
          // empty completion — retry this model without thinking, else next candidate
          noteModelFailure(model)
          lastErr = new Error(`Gemini returned an empty completion from ${model}`)
          if (withThinking) continue
          break
        } catch (err) {
          // this candidate is unusable — fall through to the next one
          if (err instanceof GeminiModelUnavailableError || err instanceof GeminiQuotaError) {
            // 404/retired counts against the model; per-minute quota does not
            if (err instanceof GeminiModelUnavailableError) noteModelFailure(model)
            lastErr = err
            break
          }
          // a thinkingConfig rejection is worth one clean retry without it
          if (withThinking && isThinkingRejection(err)) {
            lastErr = err instanceof Error ? err : new Error(String(err))
            continue
          }
          // fatal (bad key, region block, disabled API) — no candidate can fix it
          if (err instanceof GeminiFatalError) throw err
          // fast transient failures (killed body, reset connection) — the next
          // candidate can still deliver a full answer within the time budget
          if (Date.now() - attemptStart < Math.min(RETRY_ELAPSED_BUDGET_MS, timeoutMs / 2)) {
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
    throw lastErr ?? new Error('No usable Gemini model')
  } finally {
    releaseGeminiSlot()
  }
}
