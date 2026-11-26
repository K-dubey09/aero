/**
 * Pure helpers for the native Google Gemini (Generative Language) API.
 *
 * Kept dependency-free and side-effect-free so they are unit-testable:
 *  - toGeminiContents()  maps OpenAI-style chat messages to Gemini contents
 *  - parseGeminiSse()    parses `streamGenerateContent?alt=sse` chunks
 *  - extractGeminiText() pulls text out of a generateContent response
 *  - extractJson()       salvages a JSON object from a model reply
 */

export interface AiMessage { role: string; content: string }

export interface GeminiPart {
  text?: string
  /** multimodal payloads pass through untouched, e.g. { inline_data: { mime_type, data } } */
  [key: string]: unknown
}

export interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

/**
 * Map an OpenAI-style message list to Gemini contents.
 *
 * Rules:
 *  - leading `assistant` messages (before the first user turn) become the
 *    system instruction — Gemini takes that as a separate field
 *  - `assistant` inside the conversation maps to role `model`
 *  - consecutive same-role turns are merged into one content (Gemini wants
 *    loosely alternating turns)
 */
export function toGeminiContents(messages: AiMessage[]): {
  system: string | null
  contents: GeminiContent[]
} {
  const usable = messages.filter(
    (m) => m && typeof m.content === 'string' && m.content.trim().length > 0 && (m.role === 'user' || m.role === 'assistant'),
  )
  const firstUser = usable.findIndex((m) => m.role === 'user')

  const systemParts: string[] = []
  let rest = usable
  if (firstUser > 0) {
    for (const m of usable.slice(0, firstUser)) systemParts.push(m.content)
    rest = usable.slice(firstUser)
  }
  const system = systemParts.length ? systemParts.join('\n\n').trim() : null

  const contents: GeminiContent[] = []
  for (const m of rest) {
    const role: 'user' | 'model' = m.role === 'user' ? 'user' : 'model'
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push({ text: m.content })
    else contents.push({ role, parts: [{ text: m.content }] })
  }
  return { system, contents }
}

/** Pull the joined text out of one generateContent response object. */
export function extractGeminiText(json: unknown): string {
  const j = json as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> }
      finishReason?: string
    }>
    promptFeedback?: { blockReason?: string }
  }
  const cand = j.candidates?.[0]
  const parts = cand?.content?.parts ?? []
  const text = parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('')
  if (!text.trim() && j.promptFeedback?.blockReason) {
    throw new Error(`Gemini blocked the response (${j.promptFeedback.blockReason})`)
  }
  return text
}

/**
 * Incremental SSE parser for Gemini's alt=sse streaming.
 * Feed raw network chunks in, get complete data-payloads out.
 */
export function parseGeminiSse(buffer: string): { payloads: unknown[]; rest: string } {
  const payloads: unknown[] = []
  // SSE frames are separated by a blank line; each frame: "data: {...}"
  const frames = buffer.split('\n\n')
  const rest = frames.pop() ?? ''
  for (const frame of frames) {
    for (const line of frame.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const raw = trimmed.slice(5).trim()
      if (!raw || raw === '[DONE]') continue
      try {
        payloads.push(JSON.parse(raw))
      } catch {
        // partial or malformed frame — drop silently, the model stream continues
      }
    }
  }
  return { payloads, rest }
}

/** Best-effort JSON extraction from a model reply (handles fences and prose). */
export function extractJson<T>(text: string): T | null {
  if (!text) return null
  let t = text.trim()
  // strip markdown fences
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  // direct parse
  try {
    return JSON.parse(t) as T
  } catch { /* fall through */ }
  // first { to last } window
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(t.slice(start, end + 1)) as T
    } catch { /* fall through */ }
  }
  return null
}
