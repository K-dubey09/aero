/**
 * Briefing engine — shared by the /api/briefing route and the cron prefetch.
 *
 * A briefing is generated at most once per (location, AQI band, trend, hour):
 *  1. read the persistent AiCache — fresh hits cost zero compute
 *  2. miss → the grounded NLP engine answers directly (BY DESIGN summaries
 *     never consume model quota — only the AERO chat and the Telegram bot
 *     may call Gemini), result written back for every later reader
 *  3. engine hiccup → stale copy, else the deterministic template
 */
import { readAiEntry, writeAiEntry } from './ai-store'
import { cached, subtleTtlMs, aiTimeBucket } from './ai-cache'

export interface BriefingInput {
  location: string
  /** null = no readings — the briefing says so instead of implying clean air */
  aqi: number | null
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

/** Deterministic mission-control template — the floor that never breaks. */
export function template(input: BriefingInput): string {
  const aqiText = input.aqi != null ? `AQI ${input.aqi} (${input.category})` : `NO DATA (${input.category})`
  const p1 = `SITUATION — ${input.location} is at ${aqiText}; the dominant pollutant is ${input.dominant}. ${input.weather}. ${input.dispersion}.`
  const p2 = `OUTLOOK — ${input.trend}. ${input.bestWindow ? `The cleanest 3-hour window ahead is ${input.bestWindow}. ` : ''}${input.weekly}`
  const p3 = `ORDERS — ${input.aqi == null ? 'No readings right now: keep usual precautions and re-check the dashboard before going out.' : input.aqi >= 201 ? 'Keep outdoor trips short and masked (N95/FFP2).' : input.aqi >= 101 ? 'Sensitive members should trim outdoor exertion today.' : 'No special precautions needed today.'} ${input.bestWindow ? `Plan outdoor chores around ${input.bestWindow}.` : 'Re-check the dashboard before evening plans.'} Run a HEPA purifier if anyone at home has asthma or a lung condition.`
  return `${p1}\n\n${p2}\n\n${p3}`
}

/**
 * Grounded NLP briefing — the designed summary path: same mission-control
 * format, zero model quota.
 */
function nlpBriefing(input: BriefingInput): string {
  const aqi = input.aqi
  const worsens = /worsen/i.test(input.trend)
  const aqiText = aqi != null ? `AQI ${aqi} (${input.category})` : `NO DATA (${input.category})`
  const p1 = `SITUATION — ${input.location} is at ${aqiText}; the dominant pollutant is ${input.dominant}. ${input.weather}. ${input.dispersion}.`
  const p2 = `OUTLOOK — ${input.trend}.${input.bestWindow ? ` Cleanest window ahead: ${input.bestWindow}.` : ''}${worsens ? ' Conditions are expected to worsen — plan around the cleanest hours.' : ''}`
  const p3 =
    aqi == null
      ? `ORDERS — No live readings right now: keep usual precautions and re-check the dashboard before heading out.`
      : aqi >= 201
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
    input.aqi != null ? Math.round(input.aqi / 25) : 'nodata',
    input.trend,
    aiTimeBucket(), // 3-hour AI refresh period
  ].join(':')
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
 * Resolve a briefing: DB cache → grounded NLP engine (NLP-first BY DESIGN) →
 * stale DB copy → deterministic template. Never throws.
 */
export async function resolveBriefing(input: BriefingInput): Promise<BriefingResult> {
  const key = briefingCacheKey(input)
  const ttlMs = subtleTtlMs(key, TTL_BASE_MS, TTL_JITTER_MS)

  // 1. persistent cache — fresh copies answer instantly, zero compute
  const stored = await readAiEntry(key, ttlMs, STALE_MS)
  if (stored && stored.source !== 'db-degraded') {
    return { briefing: stored.text, degraded: false, cached: true, source: stored.source, model: stored.model }
  }

  // 2. NLP-first by design — one engine pass per key per refresh period
  //    (memory cache dedupes concurrent loads), persisted for every reader
  try {
    const { value, state } = await cached<{ text: string; model?: string }>(key, {
      ttlMs,
      staleMs: STALE_MS,
      max: 200,
      fn: async () => ({ text: nlpBriefing(input), model: 'AERO Lite (NLP)' }),
    })
    await writeAiEntry(key, value.text, { model: value.model })
    return {
      briefing: value.text,
      degraded: false,
      cached: state === 'hit',
      source: state === 'hit' ? 'memory' : undefined,
      model: value.model,
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'NLP engine unavailable'

    // 3. stale copy from an earlier run keeps the card alive
    if (stored) {
      return {
        briefing: stored.text,
        degraded: stored.source === 'db-degraded',
        cached: true,
        stale: true,
        source: stored.source,
        model: stored.model,
      }
    }

    // 4. deterministic floor
    return { briefing: template(input), degraded: true, cached: false, reason }
  }
}
