/**
 * @module nlp/types
 * Shared types for the AERO Lite NLP engine: the chat member profile, the
 * grounding context (live AQI snapshot fields + control-plane flags) and the
 * two supported languages. Pure data — no behavior, no dependencies.
 */

export interface NlpMember {
  name?: string
  ageGroup?: string
  conditions?: string
  outdoorHours?: number
  location?: string
}

export interface NlpContext {
  location?: string
  aqi?: number
  category?: string
  dominant?: string
  trend?: string
  bestWindow?: string | null
  weather?: string
  dispersion?: string
  pollutants?: string
  whoNote?: string
  activities?: string
  members?: NlpMember[]
  /** the subject's alert settings — grounds alerts_status answers */
  alerts?: { enabled: boolean; threshold: number; home?: string | null }
  /** the control-plane brain mode ('auto' | 'gemini' | 'nlp') */
  brainMode?: string
  /** whether the agent's tools are enabled for this subject */
  toolsEnabled?: boolean
  /** which surface is asking — shapes capability/settings answers */
  surface?: 'web' | 'telegram'
  /** true when no location could be resolved at all (no place in the message,
   *  no home area on the chat and none on the linked account) — the honest
   *  answer is a "set your home area" prompt, never a fake network error */
  noLocation?: boolean
}

export type NlpLang = 'en' | 'hinglish'
