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
  parseGeminiSse,
  geminiThinkingConfig,
  rankGeminiModels,
  type AiMessage,
} from './gemini'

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
const GEMINI_PREFERRED_DEFAULT = 'gemini-2.5-flash'
/** Static tail of the candidate chain (used when ListModels is unreachable). */
const GEMINI_STATIC_CHAIN = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash']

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
let discovery: { models: string[]; at: number } | null = null
let stickyModel: string | null = null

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
    if (!res.ok) throw new Error(`ListModels failed (${res.status})`)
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
  return chain.slice(0, 6)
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
    maxOutputTokens: opts.maxTokens ?? 1024,
  }
  if (opts.json) generationConfig.responseMimeType = 'application/json'
  const thinking = withThinking ? geminiThinkingConfig(model) : null
  if (thinking) generationConfig.thinkingConfig = thinking
  const body: Record<string, unknown> = { contents, generationConfig, safetySettings: GEMINI_SAFETY }
  if (system) body.systemInstruction = { parts: [{ text: system }] }
  return body
}

class GeminiModelUnavailableError extends Error {}

/** One REST call; throws GeminiModelUnavailableError when the model name is bad. */
async function geminiFetch(model: string, action: string, body: unknown, key: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(`${geminiBase()}/models/${encodeURIComponent(model)}:${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300)
    if (isModelUnavailable(res.status, detail)) {
      throw new GeminiModelUnavailableError(detail)
    }
    throw new Error(`Gemini error ${res.status}${detail ? `: ${detail}` : ''}`)
  }
  return res.json()
}

function isModelUnavailable(status: number, detail: string): boolean {
  return status === 404 || /not\s+found|not\s+supported|is not available|not accessible/i.test(detail)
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
): Promise<{ text: string; model: string }> {
  const key = geminiKey()
  if (!key) throw new Error('Gemini key missing')
  const candidates = await geminiCandidates(key)

  let lastErr: Error | null = null
  for (const model of candidates) {
    const thinking = geminiThinkingConfig(model)
    const variants = thinking ? [true, false] : [false]
    for (const withThinking of variants) {
      const body = geminiBody(model, system, contents, opts, withThinking)
      try {
        const json = await geminiFetch(model, 'generateContent', body, key, AbortSignal.timeout(timeoutMs))
        const text = extractGeminiText(json)
        if (text.trim()) {
          stickyModel = model
          return { text, model }
        }
        throw new Error('Empty completion from Gemini')
      } catch (err) {
        if (err instanceof GeminiModelUnavailableError) {
          lastErr = err
          break // next candidate model
        }
        // a thinkingConfig rejection is worth one clean retry without it
        if (withThinking && isThinkingRejection(err)) {
          lastErr = err instanceof Error ? err : new Error(String(err))
          continue
        }
        throw err
      }
    }
  }
  throw lastErr ?? new Error('No usable Gemini model')
}

/** Gemini SSE stream; yields text deltas. Falls through model candidates once. */
async function* geminiStream(
  system: string | null,
  contents: ReturnType<typeof toGeminiContents>['contents'],
  opts: GeminiOpts,
): AsyncGenerator<string> {
  const key = geminiKey()
  if (!key) throw new Error('Gemini key missing')
  const candidates = await geminiCandidates(key)

  let lastErr: Error | null = null
  for (const model of candidates) {
    const thinking = geminiThinkingConfig(model)
    const variants = thinking ? [true, false] : [false]
    for (const withThinking of variants) {
      try {
        const res = await fetch(
          `${geminiBase()}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify(geminiBody(model, system, contents, opts, withThinking)),
            signal: AbortSignal.timeout(55_000),
          },
        )
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 300)
          if (isModelUnavailable(res.status, detail)) throw new GeminiModelUnavailableError(detail)
          throw new Error(`Gemini stream error ${res.status}${detail ? `: ${detail}` : ''}`)
        }
        if (!res.body) throw new Error('Gemini stream returned no body')

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let any = false
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const { payloads, rest } = parseGeminiSse(buffer)
          buffer = rest
          for (const p of payloads) {
            const text = extractGeminiText(p)
            if (text) {
              any = true
              yield text
            }
          }
        }
        const tail = extractGeminiText(parseGeminiSse(buffer + '\n\n').payloads[0] ?? [])
        if (tail) yield tail
        if (!any) throw new Error('Empty Gemini stream')
        stickyModel = model
        return
      } catch (err) {
        if (err instanceof GeminiModelUnavailableError) {
          lastErr = err
          break // next candidate model
        }
        if (withThinking && isThinkingRejection(err)) {
          lastErr = err instanceof Error ? err : new Error(String(err))
          continue // same model, no thinking config
        }
        throw err
      }
    }
  }
  throw lastErr ?? new Error('No usable Gemini model for streaming')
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
  /** returns which provider/model actually answered */
  onMeta?: (meta: { provider: ProviderKind; model: string }) => void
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
    const cfg = openAiCompatConfig()!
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
    const cfg = openAiCompatConfig()!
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
