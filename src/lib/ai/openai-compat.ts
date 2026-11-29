/**
 * @module ai/openai-compat
 * The OpenAI-compatible transport (OpenAI, Groq, OpenRouter, Together,
 * DeepSeek, Ollama, Azure v1…): plain chat-completions text and SSE delta
 * streaming against the configured base URL. Thin HTTP only — provider
 * selection and key handling live in provider-config.
 */

import type { AiMessage } from '../gemini'

interface ChatCompletionLike {
  choices?: Array<{ message?: { content?: string } }>
}

export async function openAiText(cfg: { key: string; base: string; model: string }, messages: AiMessage[], timeoutMs: number): Promise<string> {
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

export async function* openAiStream(cfg: { key: string; base: string; model: string }, messages: AiMessage[]): AsyncGenerator<string> {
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
