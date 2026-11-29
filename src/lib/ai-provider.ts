/**
 * Portable AI layer for AeroGuard.
 *
 * Resolution order for text generation (first configured provider wins):
 *   1. AI_PROVIDER=gemini|openai — explicit override
 *   2. GEMINI_API_KEY (aliases GOOGLE_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY)
 *      — native Google Gemini Generative Language API. The best Flash model
 *      available on the key is negotiated automatically at runtime
 *      (ListModels, ranked, cached, sticky winner) — a fresh key works with
 *      zero configuration and new model releases need no code change.
 *      GEMINI_MODEL pins a model explicitly.
 *   3. AI_API_KEY / OPENAI_API_KEY — any OpenAI-compatible endpoint
 *      (OpenAI, Groq, OpenRouter, Together, DeepSeek, Ollama, Azure v1…)
 *   4. throws — callers fall back to their deterministic templates
 *
 * Streaming: aiChatStream() yields deltas for chat on both providers.
 * API keys are only ever sent as request headers — never logged, never
 * echoed in errors.
 */
import {
  toGeminiContents,
  extractGeminiText,
  extractGeminiCalls,
  geminiThinkingConfig,
  rankGeminiModels,
  finishReasonOf,
  MIN_ANSWER_CHARS,
  type AiMessage,
  type GeminiContent,
  type GeminiFunctionCall,
} from './gemini'
import {
  acquireGeminiSlot,
  releaseGeminiSlot,
  reportGeminiFailure,
  reportGeminiSuccess,
} from './ai-quota'

export type { AiMessage }

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'

export type ProviderKind = 'gemini' | 'openai' | 'none'

export interface ProviderInfo {
  provider: ProviderKind
  model: string
  live: boolean // true when a real model is reachable (config-wise)
}

function geminiKey(): string | null {
  return (
    process.env.GEMINI_API_KEY ??
    process.env.GOOGLE_API_KEY ??
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ??
    null
  )
}

/** Overridable so tests and restricted networks can point at a compatible endpoint. */
function geminiBase(): string {
  return (process.env.GEMINI_BASE_URL ?? GEMINI_BASE).replace(/\/+$/, '')
}

/** true when the model name was pinned by config (wins over auto-negotiation) */
function explicitGeminiModel(): string | null {
  const pinned = process.env.GEMINI_MODEL
  if (pinned) return pinned
  if (process.env.AI_MODEL && /^gemini/i.test(process.env.AI_MODEL)) return process.env.AI_MODEL
  return null
}

/** Preferred display model before any negotiation has happened. */
const GEMINI_PREFERRED_DEFAULT = 'gemini-3.8-flash'
/**
 * Static tail of the candidate chain (used when ListModels is unreachable).
 * `gemini-3.8-flash` is the current Flash generation the API itself steers
 * new users to; `gemini-flash-latest` is Google's maintained alias that always
 * resolves to the newest Flash release. The chain is walked empirically —
 * a name Google has not shipped (yet) simply 404s and the chain moves on.
 * GEMINI_MODEL pins any model explicitly and wins over this whole list.
 */
const GEMINI_STATIC_CHAIN = [
  'gemini-3.8-flash',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-3-flash',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
]

function geminiModel(): string {
  return explicitGeminiModel() ?? GEMINI_PREFERRED_DEFAULT
}

function openAiCompatConfig(): { key: string; base: string; model: string } | null {
  const key = process.env.AI_API_KEY ?? process.env.OPENAI_API_KEY
  if (!key) return null
  const base = (process.env.AI_BASE_URL ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
  const model = process.env.AI_MODEL ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini'
  return { key, base, model }
}

/** openAiCompatConfig for call sites that already know the provider is openai. */
function requireOpenAiCompatConfig(): { key: string; base: string; model: string } {
  const cfg = openAiCompatConfig()
  if (!cfg) throw new Error('AI_API_KEY is missing — set AI_API_KEY (or OPENAI_API_KEY) to use the OpenAI-compatible provider.')
  return cfg
}

/** Configured provider without touching the network (no secrets returned). */
export function aiProviderInfo(): ProviderInfo {
  const forced = (process.env.AI_PROVIDER ?? '').trim().toLowerCase()
  if (forced === 'gemini' && geminiKey()) return { provider: 'gemini', model: geminiModel(), live: true }
  if (forced === 'openai') {
    const c = openAiCompatConfig()
    if (c) return { provider: 'openai', model: c.model, live: true }
  }

  if (geminiKey()) return { provider: 'gemini', model: geminiModel(), live: true }
  const oa = openAiCompatConfig()
  if (oa) return { provider: 'openai', model: oa.model, live: true }
  return { provider: 'none', model: '', live: false }
}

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
const RETRY_ELAPSED_BUDGET_MS = 20_000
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

function noteModelFailure(model: string): void {
  const strikes = (modelFailStrikes.get(model) ?? 0) + 1
  modelFailStrikes.set(model, strikes)
  if (strikes >= 2) {
    modelCooloffUntil.set(model, Date.now() + MODEL_COOLOFF_MS)
  }
}

function noteModelSuccess(model: string): void {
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

async function geminiCandidates(key: string): Promise<string[]> {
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

interface GeminiOpts {
  maxTokens?: number
  temperature?: number
  json?: boolean
  /** Gemini function declarations — enables tool-calling turns (agent loop) */
  tools?: Array<Record<string, unknown>>
  /** fires once per completed attempt — the LAST call names the model that actually answered */
  onMeta?: (meta: { provider: ProviderKind; model: string }) => void
}

function geminiBody(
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

class GeminiModelUnavailableError extends Error {}

/** Per-model quota exhausted (HTTP 429) — another candidate model may still answer. */
class GeminiQuotaError extends Error {}

type FatalKind = 'auth' | 'geo' | 'disabled' | 'billing' | 'quota-day'

/**
 * Fatal, non-retryable Gemini failures: bad key, region block, disabled API,
 * project-level billing restriction, free-tier daily exhaustion. No candidate
 * model can fix these, so the caller must stop probing and surface a clear
 * remediation message instead.
 */
export class GeminiFatalError extends Error {
  constructor(readonly kind: FatalKind, message: string) {
    super(message)
    this.name = 'GeminiFatalError'
  }
}

/**
 * Fatal failures are sticky for a few minutes — a bad key or a region block
 * will not heal between two requests, and probing the full candidate chain on
 * every call would only burn latency and quota.
 */
const FATAL_TTL_MS = 10 * 60_000
let fatalFailure: { kind: FatalKind; message: string; at: number } | null = null

/** Clears sticky model/discovery/fatal state (test hook). */
export function __resetGeminiState() {
  stickyModel = null
  discovery = null
  fatalFailure = null
  modelCooloffUntil.clear()
  modelFailStrikes.clear()
}

/** Human-readable remediation for a fatal verdict — exported for tests. */
export function fatalMessage(kind: FatalKind): string {
  switch (kind) {
    case 'auth':
      return 'Gemini rejected the API key — verify GEMINI_API_KEY in the deployment environment variables, then redeploy.'
    case 'geo':
      return 'Gemini is not reachable from this server\'s region — deploy to a supported region (Vercel\'s default US region works, as does India).'
    case 'disabled':
      return 'The Generative Language API is not enabled for this key\'s Google project — enable it in Google AI Studio.'
    case 'billing':
      return 'Gemini requires billing to be enabled for this Google Cloud project.'
    case 'quota-day':
      return 'The Gemini free-tier daily quota is exhausted for this key — it resets at midnight Pacific Time; until then the built-in guidance answers, or add another provider (AI_API_KEY).'
  }
}

/**
 * Classify a Gemini HTTP failure (status + response detail):
 *   fatal-*  → do not try other models, surface remediation (sticky-cached)
 *   model    → this candidate is unusable, try the next one
 *   quota    → this candidate hit its per-model RPM, try the next one
 *   null     → transient/unknown, surface immediately
 *
 * 429 needs a careful split: per-minute RPM is TRANSIENT (cooldown and
 * retry), while free-tier per-day exhaustion (quotaId …PerDay… / FreeTier)
 * is project-wide — no candidate model can fix it, so it fails fast with a
 * truthful message instead of burning the whole candidate chain every call.
 */
function classifyGeminiFailure(
  status: number,
  detail: string,
): 'fatal-auth' | 'fatal-geo' | 'fatal-disabled' | 'fatal-billing' | 'fatal-quota-day' | 'model' | 'quota' | null {
  if (status === 401 || /API key not valid|API_KEY_INVALID|API key expired/i.test(detail)) return 'fatal-auth'
  if (/location is not supported|user location/i.test(detail)) return 'fatal-geo'
  if (/has not been used in project|or it is disabled|SERVICE_DISABLED/i.test(detail)) return 'fatal-disabled'
  if (status === 429) {
    // the quotaId field is the reliable signal — Google's message text says
    // "check your plan and billing details" even for plain free-tier daily
    // exhaustion, so message-word matching alone mislabels it as billing.
    // Matches both the JSON field form and the "quotaId: X" message form.
    const quotaId = (detail.match(/quotaId"?\s*[:=]\s*"?([A-Za-z0-9._/-]+)/i)?.[1] ?? '').toUpperCase()
    if (/PERDAY|FREETIER|DAILY/.test(quotaId)) return 'fatal-quota-day'
    if (/PERMINUTE/.test(quotaId)) return 'quota'
    if (/billing|CONSUMER_INVALID/i.test(detail) && !/retryDelay/i.test(detail)) return 'fatal-billing'
    return 'quota'
  }
  if (status === 403) return 'fatal-auth' // restricted / unauthorised key
  if (status === 404 || /not\s+found|not\s+supported|is not available|not accessible/i.test(detail)) return 'model'
  if ((status === 500 || status === 503) && /overload|temporarily|unavailable/i.test(detail)) return 'model'
  return null
}

/** Turn a failed HTTP response into the right typed error (caches fatal ones). */
function typedGeminiFailure(status: number, detail: string): Error {
  const verdict = classifyGeminiFailure(status, detail)
  if (verdict === 'model') return new GeminiModelUnavailableError(detail || `model unavailable (${status})`)
  if (verdict === 'quota') return new GeminiQuotaError(detail || `quota exhausted (${status})`)
  if (verdict && verdict.startsWith('fatal-')) {
    const kind = verdict.slice(6) as FatalKind
    const message = `${fatalMessage(kind)} [${status}${detail ? `: ${detail.slice(0, 160)}` : ''}]`
    fatalFailure = { kind, message, at: Date.now() }
    return new GeminiFatalError(kind, message)
  }
  return new Error(`Gemini error ${status}${detail ? `: ${detail}` : ''}`)
}

/** A sticky fatal error short-circuits every Gemini call until it expires. */
function assertNotStickyFatal(): void {
  if (fatalFailure && Date.now() - fatalFailure.at < FATAL_TTL_MS) {
    throw new GeminiFatalError(fatalFailure.kind, fatalFailure.message)
  }
}

/** Never echo the API key back inside an error message. */
function scrubKey(text: string): string {
  const key = geminiKey()
  return key ? text.split(key).join('***') : text
}

/** One REST call; throws typed errors the caller can branch on. */
async function geminiFetch(model: string, action: string, body: unknown, key: string, signal: AbortSignal): Promise<unknown> {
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

function isThinkingRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /thinking|thinkingBudget|thinkingLevel|thinking_level/i.test(msg)
}

/**
 * Gemini call with automatic model fallback and a thinking-config retry.
 * Candidate order: sticky → pinned → discovered → static chain.
 */
async function geminiCall(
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
            fatalFailure = null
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
            fatalFailure = null // a success proves the earlier fatal verdict is stale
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
async function* geminiStream(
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
          stickyModel = model
          noteModelSuccess(model)
          fatalFailure = null // a success proves the earlier fatal verdict is stale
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

/* ------------------------------------------------------------------ OpenAI-compatible */

interface ChatCompletionLike {
  choices?: Array<{ message?: { content?: string } }>
}

async function openAiText(cfg: { key: string; base: string; model: string }, messages: AiMessage[], timeoutMs: number): Promise<string> {
  const res = await fetch(`${cfg.base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({ model: cfg.model, messages }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`AI provider error ${res.status}${detail ? `: ${detail.slice(0, 180)}` : ''}`)
  }
  const json = (await res.json()) as ChatCompletionLike
  const text = json.choices?.[0]?.message?.content
  if (typeof text === 'string' && text.trim()) return text
  throw new Error('Empty completion from AI provider')
}

async function* openAiStream(cfg: { key: string; base: string; model: string }, messages: AiMessage[]): AsyncGenerator<string> {
  const res = await fetch(`${cfg.base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({ model: cfg.model, messages, stream: true }),
    signal: AbortSignal.timeout(55_000),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`AI provider error ${res.status}${detail ? `: ${detail.slice(0, 180)}` : ''}`)
  }
  if (!res.body) throw new Error('AI provider stream returned no body')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let any = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const frames = buffer.split('\n\n')
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      const line = frame.trim()
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (!raw || raw === '[DONE]') continue
      try {
        const json = JSON.parse(raw) as { choices?: Array<{ delta?: { content?: string } }> }
        const delta = json.choices?.[0]?.delta?.content
        if (delta) {
          any = true
          yield delta
        }
      } catch { /* partial frame */ }
    }
  }
  if (!any) throw new Error('Empty AI provider stream')
}

/* ------------------------------------------------------------------ public API */

export interface AiTextOpts {
  maxTokens?: number
  temperature?: number
  json?: boolean
  /** Gemini tool declarations (agent turns) — ignored by OpenAI-compatible providers */
  tools?: Array<Record<string, unknown>>
  /** returns which provider/model actually answered */
  onMeta?: (meta: { provider: ProviderKind; model: string }) => void
}

export interface AiAgentTurnResult {
  /** final answer text ('' when the model asked for tools instead) */
  text: string
  /** tool invocations the model requested on this turn */
  calls: GeminiFunctionCall[]
  model: string
}

/**
 * ONE agent turn with native Gemini function calling. The caller (agent.ts)
 * owns the loop: it executes the returned calls, appends functionCall +
 * functionResponse contents, and calls this again until a text answer arrives.
 *
 * Gemini: tools are sent as functionDeclarations and calls come back parsed.
 * OpenAI-compatible providers: tools are not supported there — the model just
 * answers from the context it has (graceful degradation, never an error).
 */
export async function aiAgentTurn(
  system: string,
  contents: GeminiContent[],
  opts: AiTextOpts & { timeoutMs?: number } = {},
): Promise<AiAgentTurnResult> {
  const info = aiProviderInfo()
  if (info.provider === 'gemini') {
    const { text, calls, model } = await geminiCall(system, contents, opts, opts.timeoutMs ?? 55_000)
    opts.onMeta?.({ provider: 'gemini', model })
    return { text, calls, model }
  }
  if (info.provider === 'openai') {
    // map text parts back to OpenAI-style messages; tool parts are skipped —
    // this provider never sees them (it cannot answer with function calls)
    const messages: AiMessage[] = [{ role: 'assistant', content: system }]
    for (const c of contents) {
      const text = c.parts
        .map((p) => (typeof p.text === 'string' && p.thought !== true ? p.text : ''))
        .join('')
        .trim()
      if (text) messages.push({ role: c.role === 'model' ? 'assistant' : 'user', content: text })
    }
    const cfg = requireOpenAiCompatConfig()
    const text = await openAiText(cfg, messages, opts.timeoutMs ?? 55_000)
    opts.onMeta?.({ provider: 'openai', model: cfg.model })
    return { text, calls: [], model: cfg.model }
  }
  throw new Error(
    'No AI provider available. Set GEMINI_API_KEY (Google AI Studio) or AI_API_KEY (+ optional AI_BASE_URL / AI_MODEL) for any OpenAI-compatible API.',
  )
}

/** Text completion: native Gemini first, then any OpenAI-compatible endpoint. */
export async function aiChatText(messages: AiMessage[], opts: AiTextOpts = {}): Promise<string> {
  const info = aiProviderInfo()

  if (info.provider === 'gemini') {
    const { system, contents } = toGeminiContents(messages)
    const { text, model } = await geminiCall(system, contents, opts, 55_000)
    opts.onMeta?.({ provider: 'gemini', model })
    return text
  }
  if (info.provider === 'openai') {
    const cfg = requireOpenAiCompatConfig()
    const text = await openAiText(cfg, messages, 55_000)
    opts.onMeta?.({ provider: 'openai', model: cfg.model })
    return text
  }

  throw new Error(
    'No AI provider available. Set GEMINI_API_KEY (Google AI Studio) or AI_API_KEY (+ optional AI_BASE_URL / AI_MODEL) for any OpenAI-compatible API.',
  )
}

/** Streaming completion — yields deltas. Same provider order as aiChatText. */
export async function* aiChatStream(messages: AiMessage[], opts: AiTextOpts = {}): AsyncGenerator<string> {
  const info = aiProviderInfo()

  if (info.provider === 'gemini') {
    const { system, contents } = toGeminiContents(messages)
    opts.onMeta?.({ provider: 'gemini', model: await resolvedGeminiModel() })
    yield* geminiStream(system, contents, opts)
    return
  }
  if (info.provider === 'openai') {
    const cfg = requireOpenAiCompatConfig()
    opts.onMeta?.({ provider: 'openai', model: cfg.model })
    yield* openAiStream(cfg, messages)
    return
  }

  throw new Error(
    'No AI provider available. Set GEMINI_API_KEY (Google AI Studio) or AI_API_KEY (+ optional AI_BASE_URL / AI_MODEL) for any OpenAI-compatible API.',
  )
}

/* ------------------------------------------------------------------ ASR */

/** Speech-to-text: Gemini audio understanding, then OpenAI-compatible ASR. */
export async function aiTranscribe(fileBase64: string, mime = 'audio/webm'): Promise<string> {
  // 1. Gemini multimodal transcription
  if (geminiKey()) {
    const { text } = await geminiCall(
      'You transcribe speech. Output ONLY the transcript text — no commentary, no labels.',
      [
        {
          role: 'user',
          parts: [
            { inline_data: { mime_type: mime || 'audio/webm', data: fileBase64 } },
            { text: 'Transcribe the speech in this audio recording.' },
          ],
        },
      ],
      { temperature: 0, maxTokens: 2000 },
      55_000,
    )
    const clean = text.trim()
    if (clean) return clean
    // empty result — fall through to the other provider
  }

  // 2. OpenAI-compatible /audio/transcriptions
  const cfg = openAiCompatConfig()
  if (cfg) {
    const asrModel = process.env.AI_ASR_MODEL ?? 'whisper-1'
    const ext = /mp4|m4a/.test(mime) ? 'm4a' : /ogg|opus/.test(mime) ? 'ogg' : /mpeg|mp3/.test(mime) ? 'mp3' : /wav/.test(mime) ? 'wav' : 'webm'
    const buffer = Buffer.from(fileBase64, 'base64')
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), `audio.${ext}`)
    form.append('model', asrModel)
    const res = await fetch(`${cfg.base}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.key}` },
      body: form,
      signal: AbortSignal.timeout(55_000),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`ASR provider error ${res.status}${detail ? `: ${detail.slice(0, 180)}` : ''}`)
    }
    const json = (await res.json()) as { text?: string }
    const text = (json.text ?? '').trim()
    if (text) return text
    throw new Error('Empty transcription from AI provider')
  }

  throw new Error(
    'Voice input needs an AI provider: set GEMINI_API_KEY or AI_API_KEY (+ optional AI_ASR_MODEL) — see README.',
  )
}
