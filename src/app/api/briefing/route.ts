import { NextRequest, NextResponse } from 'next/server'
import { aiChatText } from '@/lib/ai-provider'
import { cached } from '@/lib/ai-cache'
import { AI_LIMITS, rateLimit, rateLimitHeaders, subjectKey } from '@/lib/rate-limit'
import { getSessionUser } from '@/lib/auth'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * AI daily briefing — a mission-control situation report.
 * Cached via the shared AI cache per location+AQI band+hour so the LLM is hit
 * at most once per hour per location (with a 24 h stale-while-error net).
 * Deterministic template fallback keeps the card alive even if the model is
 * unavailable.
 */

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

interface CacheEntry { text: string; ts: number; degraded?: boolean; model?: string }
const TTL_MS = 60 * 60 * 1000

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

function template(input: BriefingInput): string {
  const p1 = `SITUATION — ${input.location} is at AQI ${input.aqi} (${input.category}); the dominant pollutant is ${input.dominant}. ${input.weather}. ${input.dispersion}.`
  const p2 = `OUTLOOK — ${input.trend}. ${input.bestWindow ? `The cleanest 3-hour window ahead is ${input.bestWindow}. ` : ''}${input.weekly}`
  const p3 = `ORDERS — ${input.aqi >= 201 ? 'Keep outdoor trips short and masked (N95/FFP2).' : input.aqi >= 101 ? 'Sensitive members should trim outdoor exertion today.' : 'No special precautions needed today.'} ${input.bestWindow ? `Plan outdoor chores around ${input.bestWindow}.` : 'Re-check the dashboard before evening plans.'} Run a HEPA purifier if anyone at home has asthma or a lung condition.`
  return `${p1}\n\n${p2}\n\n${p3}`
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as BriefingInput | null
  if (!body || !body.location || body.aqi == null) {
    return NextResponse.json({ error: 'Missing briefing context' }, { status: 400 })
  }

  // rate limit per account (or IP for guests)
  const session = getSessionUser(req)
  const gate = rateLimit(subjectKey(req, session?.uid, 'briefing'), AI_LIMITS.briefing)
  if (!gate.ok) {
    return NextResponse.json(
      { error: `Rate limit reached — try again in ~${gate.retryAfterSec}s.` },
      { status: 429, headers: rateLimitHeaders(gate) },
    )
  }

  const cacheKey = [
    'brief',
    body.location,
    Math.round(body.aqi / 25),
    body.trend,
    new Date().toISOString().slice(0, 13),
  ].join(':')

  const dataBlock = [
    `Location: ${body.location}`,
    `Current AQI (CPCB): ${body.aqi} — ${body.category}`,
    `Dominant pollutant: ${body.dominant}`,
    `Readings: ${body.readings}`,
    `Weather now: ${body.weather}`,
    `Dispersal: ${body.dispersion}`,
    `Next-hours trend: ${body.trend}`,
    `Cleanest window: ${body.bestWindow ?? 'not available'}`,
    `Past 24h: ${body.past24h}`,
    `Next 24h forecast: ${body.next24h}`,
    `Weekly pattern: ${body.weekly}`,
    `WHO comparison: ${body.whoNote}`,
    `Activity verdicts: ${body.activities}`,
    body.members ? `Family: ${body.members}` : 'Family: not set',
  ].join('\n')

  try {
    const { value, state } = await cached<CacheEntry>(cacheKey, {
      ttlMs: TTL_MS,
      staleMs: 24 * 60 * 60_000,
      max: 200,
      fn: async () => {
        const text = (await aiChatText([
          { role: 'assistant', content: SYSTEM },
          { role: 'assistant', content: `DATA BLOCK:\n${dataBlock}` },
          { role: 'user', content: 'Generate the daily air briefing now.' },
        ], { temperature: 0.7, maxTokens: 700 })).trim()
        if (!text) throw new Error('Empty completion')
        return { text, ts: Date.now(), degraded: false }
      },
    })
    if (state === 'stale') {
      // provider failed but we still hold a good copy from earlier today
      return NextResponse.json({ briefing: value.text, degraded: value.degraded ?? false, cached: true, stale: true })
    }
    return NextResponse.json({ briefing: value.text, degraded: value.degraded ?? false })
  } catch (err) {
    // provider failed with no stale copy — the template keeps the card alive,
    // and the reason surfaces the underlying misconfiguration
    const reason = err instanceof Error ? err.message : 'AI provider unavailable'
    console.error('[briefing] degraded fallback:', reason)
    return NextResponse.json({ briefing: template(body), degraded: true, cached: false, reason })
  }
}
