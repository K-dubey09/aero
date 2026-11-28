/**
 * Pure helpers for the native Google Gemini (Generative Language) API.
 *
 * Kept dependency-free and side-effect-free so they are unit-testable:
 *  - toGeminiContents()      maps OpenAI-style chat messages to Gemini contents
 *  - parseGeminiSse()        parses `streamGenerateContent?alt=sse` chunks
 *  - extractGeminiText()     pulls text out of a generateContent response
 *  - extractJson()           salvages a JSON object from a model reply
 *  - rankGeminiModels()      orders discovered models, best chat pick first
 *  - geminiThinkingConfig()  per-generation thinking configuration
 */

/**
 * Answers shorter than this when the stream/completion ends are treated as
 * "the thinking consumed the budget before the answer started" — callers
 * retry or fall back instead of showing a 1-2 word orphan bubble.
 */
export const MIN_ANSWER_CHARS = 40

export interface AiMessage { role: string; content: string }

export interface GeminiPart {
  text?: string
  /** true on thinking-model reasoning summaries — never shown to the user */
  thought?: boolean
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

/**
 * Pull the joined ANSWER text out of one generateContent response object.
 *
 * Thinking models emit their reasoning as extra parts marked `thought: true`
 * (summaries) before/alongside the answer. Those are internal reasoning —
 * they must never surface as reply text, and counting them as output makes
 * small token budgets look "cut after 1-2 words". Only real answer parts
 * are joined here.
 */
export function extractGeminiText(json: unknown): string {
  const j = json as {
    candidates?: Array<{
      content?: { parts?: Array<GeminiPart> }
      finishReason?: string
    }>
    promptFeedback?: { blockReason?: string }
  }
  const cand = j.candidates?.[0]
  const parts = cand?.content?.parts ?? []
  const text = parts
    .filter((p) => typeof p?.text === 'string' && p.thought !== true)
    .map((p) => p.text as string)
    .join('')
  if (!text.trim() && j.promptFeedback?.blockReason) {
    throw new Error(`Gemini blocked the response (${j.promptFeedback.blockReason})`)
  }
  return text
}

/**
 * The candidate's finishReason ('STOP', 'MAX_TOKENS', 'SAFETY', …) — used to
 * detect a token budget exhausted by thinking before the real answer started.
 */
export function finishReasonOf(json: unknown): string | null {
  const j = json as { candidates?: Array<{ finishReason?: string }> }
  return j.candidates?.[0]?.finishReason ?? null
}

/* ------------------------------------------------------------ function calling */

/** One tool invocation the model asked for (functionCall part of a response). */
export interface GeminiFunctionCall {
  name: string
  args: Record<string, unknown>
}

/**
 * Pull every tool invocation out of one generateContent response.
 *
 * Thinking models emit reasoning parts marked `thought: true` — those never
 * carry function calls, but the filter keeps the extractor symmetric with
 * extractGeminiText. Args arrive as an object (sometimes null when the model
 * passes no parameters) and are normalised defensively: a call with a missing
 * or malformed name is dropped rather than executed.
 */
export function extractGeminiCalls(json: unknown): GeminiFunctionCall[] {
  if (!json || typeof json !== 'object') return []
  const j = json as {
    candidates?: Array<{ content?: { parts?: Array<GeminiPart & { functionCall?: { name?: string; args?: unknown } }> } }>
  }
  const parts = j.candidates?.[0]?.content?.parts ?? []
  const calls: GeminiFunctionCall[] = []
  for (const p of parts) {
    if (p.thought === true) continue
    const fc = p.functionCall
    if (!fc || typeof fc.name !== 'string' || !fc.name.trim()) continue
    const args =
      fc.args && typeof fc.args === 'object' && !Array.isArray(fc.args)
        ? (fc.args as Record<string, unknown>)
        : {}
    calls.push({ name: fc.name.trim(), args })
  }
  return calls
}

/**
 * Function-response part builders for the agent loop — the contents Gemini
 * expects after a tool ran: the model's call echoed as role "model", the
 * result handed back as role "user" with a functionResponse part.
 */
export function functionCallContents(calls: GeminiFunctionCall[]): GeminiContent {
  return {
    role: 'model',
    parts: calls.map((c) => ({ functionCall: { name: c.name, args: c.args } })),
  }
}

export function functionResponseContent(name: string, result: unknown): GeminiContent {
  return {
    role: 'user',
    parts: [
      {
        functionResponse: {
          name,
          response: typeof result === 'string' ? { result } : { result: JSON.stringify(result) },
        },
      },
    ],
  }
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

/**
 * thinkingConfig for a model — or null when the model predates thinking.
 *
 * Gemini 2.5 family: `thinkingBudget` (0 disables thinking → fastest answers).
 * Gemini 3+ family: `thinkingBudget` is deprecated there (requests mixing both
 * fields are rejected), `thinkingLevel` is the supported control.
 * Unversioned aliases (gemini-flash-latest) get the modern field — the caller
 * retries once without any thinkingConfig if a model rejects it.
 */
export function geminiThinkingConfig(model: string): Record<string, unknown> | null {
  const m = model.match(/gemini-(\d+)(?:\.(\d+))?/i)
  if (!m) return { thinkingLevel: 'low' }
  const major = Number(m[1])
  const minor = Number(m[2] ?? 0)
  if (major >= 3) return { thinkingLevel: 'low' }
  if (major === 2 && minor >= 5) return { thinkingBudget: 0 }
  return null
}

/**
 * Rank discovered Gemini model names, best text-chat pick first.
 *
 * Keeps only text-capable chat models (the Flash family dominates — fast and
 * cheap enough for a free-tier assistant), drops embedding / speech / image /
 * live variants, and orders by generation (NEWEST FIRST — the deployment's
 * operator prefers the newest Flash generation, e.g. gemini-3.8-flash, with
 * the maintained flash-latest alias and older generations as fallbacks).
 * GEMINI_MODEL pins any model explicitly and wins over this ranking.
 */
export function rankGeminiModels(names: string[]): string[] {
  const nonText = /embedding|aqa|imagen|image|tts|audio|live|veo|lyria|robotics|computer-use|native/i
  const usable = names.filter((n) => /^gemini-/i.test(n) && !nonText.test(n))
  const score = (n: string): number => {
    const v = n.match(/gemini-(\d+)(?:\.(\d+))?/i)
    const major = v ? Number(v[1]) : 0
    const minor = v ? Number(v[2] ?? 0) : 0
    let s = major * 1000 + minor * 10
    if (/flash/i.test(n)) s += 5000 // flash family always outranks older/larger text models
    if (/latest/i.test(n)) s += 8 // maintained alias tracks the recommended model
    if (/lite/i.test(n)) s -= 15 // full flash > lite for quality-sensitive advice
    if (/preview|exp/i.test(n)) s -= 3 // stable slightly preferred at equal generation
    if (/thinking/i.test(n)) s -= 40 // thinking variants are slower and pricier
    return s
  }
  return [...new Set(usable)].sort((a, b) => score(b) - score(a) || a.localeCompare(b))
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
