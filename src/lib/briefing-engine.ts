/**
 * Briefing engine — shared by the /api/briefing route and the cron prefetch.
 *
 * A briefing is generated at most once per (location, AQI band, trend, hour):
 *  1. read the persistent AiCache (SQLite) — fresh hits cost zero model calls
 *  2. miss → ONE governor-paced Gemini call, result written back to SQLite
 *  3. provider failure → stale copy, else the deterministic template
 *
 * The NLP copilot is the last-resort brain: when Gemini is unavailable and no
 * cached copy exists, a grounded, language-aware fallback keeps the card useful.
 */
import { aiChatText } from './ai-provider'
import { readAiEntry, writeAiEntry, providerHealthy, aiCacheScope } from './ai-store'
import { cached, subtleTtlMs, aiTimeBucket } from './ai-cache'

export interface BriefingInput {
  location: string
  aqi: number
  category: string
  dominant: string
  readings: string
  weather: string
  dispersion: string
  trend: string
  bestWindow: string | null
  past24h: string
  next24h: string
  weekly: string
  whoNote: string
  activities: string
  members?: string
}

/**
 * AI refresh period: every answer lives 2.5-3 h (base + subtle per-key jitter
 * so expiries never align into a quota spike). One model call per place per
 * period; everything in between — including cold starts on other instances —
 * reads the persistent store.
 */
const TTL_BASE_MS = 150 * 60_000 // 2.5 h
const TTL_JITTER_MS = 30 * 60_000 // +0-30 min, deterministic per key
const STALE_MS = 48 * 60 * 60 * 1000 // failure safety net: yesterday's answer

const SYSTEM = `You are AERO, the briefing officer of AeroGuard — an air-quality command center for India.

Write a DAILY AIR BRIEFING: a tight situation report for a household operator.

FORMAT (plain text, no markdown syntax, no headings, no tables):
- Exactly 3 short paragraphs separated by blank lines.
- Paragraph 1 "SITUATION": current AQI, category, dominant pollutant and what the atmosphere is doing (wind/humidity/rain), grounded ONLY in the data.
- Paragraph 2 "OUTLOOK": the next-hours trend, the cleanest window, and one pattern from the past week (morning vs evening peaks) if provided.
- Paragraph 3 "ORDERS": exactly 2-3 concrete directives, prioritised for the family members listed (name them if present). Mention masks/purifier/ventilation only where warranted by the AQI level.

RULES
- Use ONLY numbers and facts from the provided data block. Never invent events or sources.
- Max 220 words total. Precise, calm, mission-control tone. Simple English.`

/** Deterministic mission-control template — the floor that never breaks. */
export function template(input: BriefingInput): string {
  const p1 = `SITUATION — ${input.location} is at AQI ${input.aqi} (${input.category}); the dominant pollutant is ${input.dominant}. ${input.weather}. ${input.dispersion}.`
  const p2 = `OUTLOOK — ${input.trend}. ${input.bestWindow ? `The cleanest 3-hour window ahead is ${input.bestWindow}. ` : ''}${input.weekly}`
  const p3 = `ORDERS — ${input.aqi >= 201 ? 'Keep outdoor trips short and masked (N95/FFP2).' : input.aqi >= 101 ? 'Sensitive members should trim outdoor exertion today.' : 'No special precautions needed today.'} ${input.bestWindow ? `Plan outdoor chores around ${input.bestWindow}.` : 'Re-check the dashboard before evening plans.'} Run a HEPA purifier if anyone at home has asthma or a lung condition.`
  return `${p1}\n\n${p2}\n\n${p3}`
}

/** N95-grade NLP fallback when no AI provider answers and no cache exists. */
function nlpBriefing(input: BriefingInput): string {
  const aqi = input.aqi
  const worsens = /worsen/i.test(input.trend)
  const p1 = `SITUATION — ${input.location} is at AQI ${aqi} (${input.category}); the dominant pollutant is ${input.dominant}. ${input.weather}. ${input.dispersion}.`
  const p2 = `OUTLOOK — ${input.trend}.${input.bestWindow ? ` Cleanest window ahead: ${input.bestWindow}.` : ''}${worsens ? ' Conditions are expected to worsen — plan around the cleanest hours.' : ''}`
  const p3 =
    aqi >= 201
      ? `ORDERS — Keep outdoor trips short and masked (N95/FFP2). Run HEPA purifiers and keep windows closed until the next clean window.`
      : aqi >= 101
        ? `ORDERS — Sensitive members (children, seniors, asthma) should trim outdoor exertion. Use the cleanest window for any outdoor work.`
        : `ORDERS — No special precautions needed. Good time for outdoor plans before conditions change.`
  return `${p1}\n\n${p2}\n\n${p3}`
}

/**
 * Cache key — must match exactly between route, cron warm-up and this module
 * so warmed briefings are hits when users ask for the same place/hour.
 */
export function briefingCacheKey(input: Pick<BriefingInput, 'location' | 'aqi' | 'trend'>): string {
  return [
    'brief',
    input.location,
    Math.round(input.aqi / 25),
    input.trend,
    aiTimeBucket(), // 3-hour AI refresh period
  ].join(':')
}

function dataBlock(input: BriefingInput): string {
  return [
    `Location: ${input.location}`,
    `Current AQI (CPCB): ${input.aqi} — ${input.category}`,
    `Dominant pollutant: ${input.dominant}`,
    `Readings: ${input.readings}`,
    `Weather now: ${input.weather}`,
    `Dispersal: ${input.dispersion}`,
    `Next-hours trend: ${input.trend}`,
    `Cleanest window: ${input.bestWindow ?? 'not available'}`,
    `Past 24h: ${input.past24h}`,
    `Next 24h forecast: ${input.next24h}`,
    `Weekly pattern: ${input.weekly}`,
    `WHO comparison: ${input.whoNote}`,
    `Activity verdicts: ${input.activities}`,
    input.members ? `Family: ${input.members}` : 'Family: not set',
  ].join('\n')
}

export interface BriefingResult {
  briefing: string
  degraded: boolean
  cached: boolean
  stale?: boolean
  source?: 'db-fresh' | 'db-stale' | 'db-degraded' | 'memory'
  model?: string
  reason?: string
}

/**
 * Resolve a briefing: DB cache → Gemini (governor-paced, memory-deduped) →
 * stale DB copy → NLP grounding → deterministic template. Never throws.
 */
export async function resolveBriefing(input: BriefingInput): Promise<BriefingResult> {
  // scoped by provider+key so a key rotation invalidates cached answers
  const key = `${aiCacheScope()}:${briefingCacheKey(input)}`
  const ttlMs = subtleTtlMs(key, TTL_BASE_MS, TTL_JITTER_MS)

  // 1. persistent cache — fresh copies answer instantly, zero model calls
  const stored = await readAiEntry(key, ttlMs, STALE_MS)
  if (stored && stored.source !== 'db-degraded') {
    return { briefing: stored.text, degraded: false, cached: true, source: stored.source, model: stored.model }
  }

  // 2. one model call per key per refresh period (memory cache dedupes concurrent loads)
  try {
    const { value, state } = await cached<{ text: string; model?: string }>(key, {
      ttlMs,
      staleMs: STALE_MS,
      max: 200,
      fn: async () => {
        const text = (
          await aiChatText(
            [
              { role: 'assistant', content: SYSTEM },
              { role: 'assistant', content: `DATA BLOCK:\n${dataBlock(input)}` },
              { role: 'user', content: 'Generate the daily air briefing now.' },
            ],
            { temperature: 0.7, maxTokens: 1600 }, // thinking models reason out of this budget first
          )
        ).trim()
        if (!text) throw new Error('Empty completion')
        return { text }
      },
    })
    await writeAiEntry(key, value.text)
    return {
      briefing: value.text,
      degraded: false,
      cached: state === 'hit',
      source: state === 'hit' ? 'memory' : undefined,
      ...(value.model ? { model: value.model } : {}),
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'AI provider unavailable'

    // 3. stale copy from an earlier run — keep its degraded flag honest so a
    //    stored NLP answer is never mistaken for a real model briefing
    if (stored) {
      const storedDegraded = stored.source === 'db-degraded'
      return {
        briefing: stored.text,
        degraded: storedDegraded,
        cached: true,
        stale: true,
        source: stored.source,
        model: stored.model,
        ...(storedDegraded ? { reason } : {}),
      }
    }

    // 4. NLP fallback — grounded in the live data block, language-aware
    if (!providerHealthy()) {
      const text = nlpBriefing(input)
      await writeAiEntry(key, text, { degraded: true })
      return { briefing: text, degraded: true, cached: false, source: 'db-degraded', reason }
    }

    // 5. deterministic floor
    return { briefing: template(input), degraded: true, cached: false, reason }
  }
}
