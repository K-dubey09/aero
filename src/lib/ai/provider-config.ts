/**
 * @module ai/provider-config
 * Provider resolution for the portable AI layer (env-only, no network): which
 * brain is configured (native Gemini via GEMINI_API_KEY — the ONLY Gemini
 * credential name since the v4.11 canonicalisation, so the dashboard and the
 * code always agree; any OpenAI-compatible endpoint via AI_API_KEY/
 * OPENAI_API_KEY) and which model names to use (GEMINI_MODEL pin, display
 * default, static candidate chain). aiProviderInfo() never returns secrets;
 * no key configured → 'none' so callers degrade to their deterministic
 * templates.
 */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'

export type ProviderKind = 'gemini' | 'openai' | 'none'

export interface ProviderInfo {
  provider: ProviderKind
  model: string
  live: boolean // true when a real model is reachable (config-wise)
}

export function geminiKey(): string | null {
  // GEMINI_API_KEY is the single canonical name (v4.11) — the GOOGLE_*
  // aliases were retired so a deployment can never silently resolve a key
  // the dashboard does not show
  return process.env.GEMINI_API_KEY?.trim() || null
}

/** Overridable so tests and restricted networks can point at a compatible endpoint. */
export function geminiBase(): string {
  return (process.env.GEMINI_BASE_URL ?? GEMINI_BASE).replace(/\/+$/, '')
}

/** true when the model name was pinned by config (wins over auto-negotiation) */
export function explicitGeminiModel(): string | null {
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
export const GEMINI_STATIC_CHAIN = [
  'gemini-3.8-flash',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-3-flash',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
]

export function geminiModel(): string {
  return explicitGeminiModel() ?? GEMINI_PREFERRED_DEFAULT
}

export function openAiCompatConfig(): { key: string; base: string; model: string } | null {
  const key = process.env.AI_API_KEY ?? process.env.OPENAI_API_KEY
  if (!key) return null
  const base = (process.env.AI_BASE_URL ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
  const model = process.env.AI_MODEL ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini'
  return { key, base, model }
}

/** openAiCompatConfig for call sites that already know the provider is openai. */
export function requireOpenAiCompatConfig(): { key: string; base: string; model: string } {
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
