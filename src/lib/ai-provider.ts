/**
 * Portable AI layer for AeroGuard.
 *
 * Resolution order for text generation:
 *   1. z-ai-web-dev-sdk — available inside the z.ai sandbox
 *   2. Any OpenAI-compatible endpoint via env vars (AI_API_KEY / OPENAI_API_KEY,
 *      AI_BASE_URL, AI_MODEL) — works with OpenAI, Groq, OpenRouter, Together,
 *      DeepSeek, Ollama, LM Studio, Azure OpenAI (v1 path) etc.
 *   3. throws — callers fall back to their deterministic templates
 *
 * The z-ai SDK is imported dynamically so a missing/broken sandbox config can
 * never crash route modules at import time on other hosts.
 */

export interface AiMessage { role: string; content: string }

function openAiCompatConfig(): { key: string; base: string; model: string } | null {
  const key = process.env.AI_API_KEY ?? process.env.OPENAI_API_KEY
  if (!key) return null
  const base = (process.env.AI_BASE_URL ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
  const model = process.env.AI_MODEL ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini'
  return { key, base, model }
}

async function tryZaiCreate(): Promise<AiSdkLike | null> {
  try {
    const mod = await import('z-ai-web-dev-sdk')
    const ZAI = (mod as { default?: ZaiConstructor }).default
    if (!ZAI) return null
    return await ZAI.create()
  } catch {
    return null
  }
}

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

/** Text completion: z-ai sandbox first, then OpenAI-compatible, else throws. */
export async function aiChatText(messages: AiMessage[]): Promise<string> {
  const zai = await tryZaiCreate()
  if (zai) {
    const completion = await zai.chat.completions.create({
      messages,
      thinking: { type: 'disabled' },
    })
    const text = completion.choices?.[0]?.message?.content
    if (typeof text === 'string' && text.trim()) return text
  }

  const cfg = openAiCompatConfig()
  if (cfg) {
    const res = await fetch(`${cfg.base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.key}`,
      },
      body: JSON.stringify({ model: cfg.model, messages }),
      signal: AbortSignal.timeout(55_000),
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

  throw new Error(
    'No AI provider available. Set AI_API_KEY (+ optional AI_BASE_URL / AI_MODEL) for any OpenAI-compatible API, or run inside the z-ai sandbox.',
  )
}

/** Speech-to-text: z-ai sandbox first, then OpenAI-compatible /audio/transcriptions, else throws. */
export async function aiTranscribe(fileBase64: string, mime = 'audio/webm'): Promise<string> {
  const zai = await tryZaiCreate()
  if (zai) {
    const res = await zai.audio.asr.create({ file_base64: fileBase64 })
    const text = (res?.text ?? '').trim()
    if (text) return text
  }

  const cfg = openAiCompatConfig()
  if (cfg) {
    const model = process.env.AI_ASR_MODEL ?? 'whisper-1'
    const ext = /mp4|m4a/.test(mime) ? 'm4a' : /ogg|opus/.test(mime) ? 'ogg' : /mpeg|mp3/.test(mime) ? 'mp3' : /wav/.test(mime) ? 'wav' : 'webm'
    const buffer = Buffer.from(fileBase64, 'base64')
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), `audio.${ext}`)
    form.append('model', model)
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
    'Voice input needs an AI provider: set AI_API_KEY (+ optional AI_BASE_URL, AI_ASR_MODEL) for any OpenAI-compatible API, or run inside the z-ai sandbox.',
  )
}
