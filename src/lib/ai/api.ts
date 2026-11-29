/**
 * @module ai/api
 * The provider-agnostic public API: ONE agent turn with native function
 * calling (aiAgentTurn), text completion (aiChatText) and streaming
 * completion (aiChatStream) — native Gemini first, any OpenAI-compatible
 * endpoint second, a clear "no provider" error otherwise. Keys travel only
 * as request headers, never into logs or error messages.
 */

import { toGeminiContents, type AiMessage, type GeminiContent, type GeminiFunctionCall } from '../gemini'
import { aiProviderInfo, requireOpenAiCompatConfig, type ProviderKind } from './provider-config'
import { geminiCall, resolvedGeminiModel } from './gemini-engine'
import { geminiStream } from './gemini-stream'
import { openAiText, openAiStream } from './openai-compat'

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
