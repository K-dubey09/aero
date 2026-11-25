import { NextRequest, NextResponse } from 'next/server'
import ZAI from 'z-ai-web-dev-sdk'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * AI daily briefing — a mission-control situation report.
 * Cached in memory per location+hour so the LLM is hit at most once per
 * hour per location. Deterministic template fallback keeps the card alive
 * even if the model is unavailable.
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

interface CacheEntry { text: string; ts: number; degraded?: boolean }
const CACHE = new Map<string, CacheEntry>()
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

  const cacheKey = `${body.location}:${body.aqi}:${body.trend}`
  const cached = CACHE.get(cacheKey)
  if (cached && Date.now() - cached.ts < TTL_MS) {
    return NextResponse.json({ briefing: cached.text, degraded: cached.degraded ?? false, cached: true })
  }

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
    const zai = await ZAI.create()
    const completion = await zai.chat.completions.create({
      messages: [
        { role: 'assistant', content: SYSTEM },
        { role: 'assistant', content: `DATA BLOCK:\n${dataBlock}` },
        { role: 'user', content: 'Generate the daily air briefing now.' },
      ],
      thinking: { type: 'disabled' },
    })
    const text = completion.choices?.[0]?.message?.content?.trim()
    if (!text) throw new Error('Empty completion')
    CACHE.set(cacheKey, { text, ts: Date.now() })
    return NextResponse.json({ briefing: text })
  } catch {
    const text = template(body)
    CACHE.set(cacheKey, { text, ts: Date.now(), degraded: true })
    return NextResponse.json({ briefing: text, degraded: true })
  }
}
