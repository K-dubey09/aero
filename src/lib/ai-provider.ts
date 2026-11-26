/**
 * Portable AI layer for AeroGuard.
 *
 * Resolution order for text generation (first configured provider wins):
 *   1. AI_PROVIDER=gemini|openai|zai  — explicit override
 *   2. GEMINI_API_KEY  — native Google Gemini (Generative Language API),
 *      model from GEMINI_MODEL / AI_MODEL (default gemini-2.5-flash)
 *   3. AI_API_KEY / OPENAI_API_KEY — any OpenAI-compatible endpoint
 *      (OpenAI, Groq, OpenRouter, Together, DeepSeek, Ollama, Azure v1…)
 *   4. z-ai-web-dev-sdk — inside the z.ai sandbox only
 *   5. throws — callers fall back to their deterministic templates
 *
 * Streaming: aiChatStream() yields deltas for chat; providers without native
 * streaming (z-ai) yield one full-shot delta.
 *
 * The z-ai SDK is imported dynamically so a missing/broken sandbox config can
 * never crash route modules at import time on other hosts. API keys are only
 * ever sent as request headers — never logged, never echoed in errors.
 */
import { toGeminiContents, extractGeminiText, parseGeminiSse, type AiMessage } from './gemini'

export type { AiMessage }

/** Ephemeral serverless hosts: the z-ai SDK needs its sandbox runtime, skip it there. */
const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash'
/** tried in order when a model name is unavailable on the caller's key */
const GEMINI_FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest']

export type ProviderKind = 'gemini' | 'openai' | 'zai' | 'none'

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

function geminiModel(): string {
  const explicit = process.env.GEMINI_MODEL
  if (explicit) return explicit
  if (process.env.AI_MODEL && /^gemini/i.test(process.env.AI_MODEL)) return process.env.AI_MODEL
  return GEMINI_DEFAULT_MODEL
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
  if (forced === 'zai' && !IS_SERVERLESS) return { provider: 'zai', model: 'z-ai', live: true }

  if (geminiKey()) return { provider: 'gemini', model: geminiModel(), live: true }
  const oa = openAiCompatConfig()
  if (oa) return { provider: 'openai', model: oa.model, live: true }
  if (!IS_SERVERLESS) return { provider: 'zai', model: 'z-ai', live: true }
  return { provider: 'none', model: '', live: false }
}

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms)),
  ])

/* ------------------------------------------------------------------ z-ai sandbox */

interface ChatCompletionLike {
  choices?: Array<{ message?: { content?: string } }>
}
interface AsrResponseLike {
  text?: string
}
interface AiSdkLike {
  chat: {
    completions: {
      create: (args: { messages: AiMessage[]; thinking?: { type: string } }) => Promise<ChatCompletionLike>
    }
  }
  audio: {
    asr: {
      create: (args: { file_base64: string }) => Promise<AsrResponseLike>
    }
  }
}
type ZaiConstructor = { create: () => Promise<AiSdkLike> }

async function tryZaiCreate(): Promise<AiSdkLike | null> {
  if (IS_SERVERLESS) return null
  try {
    const mod = await import('z-ai-web-dev-sdk')
    const ZAI = (mod as { default?: ZaiConstructor }).default
    if (!ZAI) return null
    // hard 4s cap: on non-sandbox hosts the SDK can hang probing for its
    // gateway config, which used to stall chat/briefing for the full request
    return await withTimeout(ZAI.create(), 4000)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ Gemini */

const GEMINI_SAFETY = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
].map((category) => ({ category, threshold: 'BLOCK_ONLY_HIGH' }))

function isThinkingModel(model: string): boolean {
  return /gemini-(2\.5|3)/i.test(model)
}

interface GeminiOpts {
  maxTokens?: number
  temperature?: number
  json?: boolean
}

function geminiBody(model: string, system: string | null, contents: ReturnType<typeof toGeminiContents>['contents'], opts: GeminiOpts) {
  const generationConfig: Record<string, unknown> = {
    temperature: opts.temperature ?? 0.7,
    maxOutputTokens: opts.maxTokens ?? 1024,
  }
  if (opts.json) generationConfig.responseMimeType = 'application/json'
  if (isThinkingModel(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 }
  const body: Record<string, unknown> = { contents, generationConfig, safetySettings: GEMINI_SAFETY }
  if (system) body.systemInstruction = { parts: [{ text: system }] }
  return body
}

class GeminiModelUnavailableError extends Error {}

/** One REST call; throws GeminiModelUnavailableError when the model name is bad. */
async function geminiFetch(model: string, action: string, body: unknown, key: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300)
    if (res.status === 404 || /not\s+found|not\s+supported|is not available/i.test(detail)) {
      throw new GeminiModelUnavailableError(detail)
    }
    throw new Error(`Gemini error ${res.status}${detail ? `: ${detail}` : ''}`)
  }
  return res.json()
}

/**
 * Gemini call with automatic model fallback. Retries once without
 * thinkingConfig when a non-thinking model rejects that field.
 */
async function geminiCall(
  system: string | null,
  contents: ReturnType<typeof toGeminiContents>['contents'],
  opts: GeminiOpts,
  timeoutMs: number,
): Promise<{ text: string; model: string }> {
  const key = geminiKey()
  if (!key) throw new Error('Gemini key missing')
  const preferred = geminiModel()
  const candidates = [preferred, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== preferred)]

  let lastErr: Error | null = null
  for (const model of candidates) {
    for (const withThinking of [true, false]) {
      const body = geminiBody(model, system, contents, opts)
      if (!withThinking) delete (body.generationConfig as Record<string, unknown>).thinkingConfig
      try {
        const json = await geminiFetch(model, 'generateContent', body, key, AbortSignal.timeout(timeoutMs))
        const text = extractGeminiText(json)
        if (text.trim()) return { text, model }
        throw new Error('Empty completion from Gemini')
      } catch (err) {
        if (err instanceof GeminiModelUnavailableError) {
          lastErr = err
          break // next candidate model
        }
        // a thinkingConfig rejection is worth one clean retry without it
        if (withThinking && isThinkingModel(model) && /thinking/i.test(err instanceof Error ? err.message : '')) {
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
  const preferred = geminiModel()
  const candidates = [preferred, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== preferred)]

  let lastErr: Error | null = null
  for (const model of candidates) {
    try {
      const res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(geminiBody(model, system, contents, opts)),
        signal: AbortSignal.timeout(55_000),
      })
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300)
        if (res.status === 404 || /not\s+found|not\s+supported/i.test(detail)) throw new GeminiModelUnavailableError(detail)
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
      return
    } catch (err) {
      if (err instanceof GeminiModelUnavailableError) {
        lastErr = err
        continue // try next model
      }
      throw err
    }
  }
  throw lastErr ?? new Error('No usable Gemini model for streaming')
}

/* ------------------------------------------------------------------ OpenAI-compatible */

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

/** Text completion: configured provider first (gemini/openai), z-ai sandbox as fallback. */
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

  // z-ai sandbox fallback (json mode allowed — unparseable replies are
  // salvaged by extractJson, and callers keep a deterministic fallback)
  if (!IS_SERVERLESS) {
    const zai = await tryZaiCreate()
    if (zai) {
      const completion = await zai.chat.completions.create({
        messages,
        thinking: { type: 'disabled' },
      })
      const text = completion.choices?.[0]?.message?.content
      if (typeof text === 'string' && text.trim()) {
        opts.onMeta?.({ provider: 'zai', model: 'z-ai' })
        return text
      }
    }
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
    opts.onMeta?.({ provider: 'gemini', model: geminiModel() })
    yield* geminiStream(system, contents, opts)
    return
  }
  if (info.provider === 'openai') {
    const cfg = openAiCompatConfig()!
    opts.onMeta?.({ provider: 'openai', model: cfg.model })
    yield* openAiStream(cfg, messages)
    return
  }

  // z-ai sandbox: single-shot, surfaced as one delta
  if (!IS_SERVERLESS) {
    const zai = await tryZaiCreate()
    if (zai) {
      const completion = await zai.chat.completions.create({
        messages,
        thinking: { type: 'disabled' },
      })
      const text = completion.choices?.[0]?.message?.content
      if (typeof text === 'string' && text.trim()) {
        opts.onMeta?.({ provider: 'zai', model: 'z-ai' })
        yield text
        return
      }
    }
  }

  throw new Error(
    'No AI provider available. Set GEMINI_API_KEY (Google AI Studio) or AI_API_KEY (+ optional AI_BASE_URL / AI_MODEL) for any OpenAI-compatible API.',
  )
}

/* ------------------------------------------------------------------ ASR */

/** Speech-to-text: Gemini audio understanding, then OpenAI-compatible ASR, then z-ai sandbox. */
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
    // empty result — fall through to the other providers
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

  // 3. z-ai sandbox
  if (!IS_SERVERLESS) {
    const zai = await tryZaiCreate()
    if (zai) {
      const res = await zai.audio.asr.create({ file_base64: fileBase64 })
      const text = (res?.text ?? '').trim()
      if (text) return text
    }
  }

  throw new Error(
    'Voice input needs an AI provider: set GEMINI_API_KEY or AI_API_KEY (+ optional AI_ASR_MODEL) — see README.',
  )
}
