import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { getAirQuality } from '@/lib/data-store'
import {
  whoExceedance, cigarettesPerDay, dispersionScore, planActivities,
  weeklyPattern, anomalies, contribution,
  type HourlyPoint, type WeatherNow,
} from '@/lib/analytics'
import type { PollutantKey } from '@/lib/aqi'
import type { AirSourceInfo } from '@/lib/airq-types'

export const dynamic = 'force-dynamic'
// keep AQI loads comfortably inside any plan's function-timeout window
export const maxDuration = 60

/**
 * Edge-cache policy (v4.11 speed work):
 *
 *   plain reads   → `s-maxage=300, stale-while-revalidate=600`: the Vercel CDN
 *                   serves repeat loads of the SAME place from the edge in a
 *                   few milliseconds — across every serverless instance and
 *                   every cold start, even with no Upstash tier configured —
 *                   while the function's own three-tier store keeps serving
 *                   and revalidating underneath. The payload is public,
 *                   place-derived data (no session, no cookies, no
 *                   personalisation), so edge sharing is safe.
 *   refresh modes → `no-store`: soft/hard refresh must ALWAYS reach the
 *                   function (the background revalidation and the upstream
 *                   re-pull happen there), never a cached copy.
 */
const EDGE_CACHE = 'public, max-age=0, s-maxage=300, stale-while-revalidate=600'
const NO_STORE = 'no-store, max-age=0'

interface RawPayload {
  city: { id: string; name: string; region: string; lat: number; lon: number; isCustom?: boolean; nearestKm?: number | null }
  updatedAt: string
  localTime: string
  aqi: number
  category: { label: string; hex: string; glow: string; summary: string }
  dominant: { key: PollutantKey; name: string; full: string } | null
  pollutants: Array<{ key: PollutantKey; name: string; full: string; unit: string; value: number | null; subIndex: number | null; who: number | null }>
  weather: WeatherNow
  hourly: HourlyPoint[]
  nowIndex: number
  bestWindow: { start: string; end: string; aqi: number; pretty: string } | null
  daily: Array<{ date: string; label: string; aqi: number; max: number; category: string; hex: string; isPast: boolean }>
  trend: { direction: 'improving' | 'worsening' | 'stable'; deltaPct: number; pastMean: number | null; nextMean: number | null }
  source?: AirSourceInfo
}

function enrich(raw: RawPayload) {
  const readings: Partial<Record<PollutantKey, number | null>> = {}
  for (const p of raw.pollutants) readings[p.key] = p.value

  return {
    who: whoExceedance(readings),
    cigarettes: cigarettesPerDay(readings.pm25 ?? null),
    dispersion: dispersionScore(raw.weather),
    activities: planActivities(raw.hourly, raw.nowIndex),
    weekly: weeklyPattern(raw.hourly, raw.nowIndex),
    anomalies: anomalies(raw.hourly, raw.nowIndex),
    contributions: contribution(readings),
  }
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const qs = new URLSearchParams()
  for (const key of ['city', 'lat', 'lon', 'name', 'region']) {
    const v = sp.get(key)
    if (v) qs.set(key, v)
  }
  if (![...qs.keys()].length) qs.set('city', 'delhi')

  // Refresh semantics (the two dashboard buttons):
  //   refresh=1    → the frontend re-asks the BACKEND; the store answers from
  //                  its cache and revalidates itself in the background
  //   refresh=hard → the backend also re-pulls the upstream source, updates
  //                  its own database, then answers with the fresh snapshot
  const mode = sp.get('refresh') ?? ''
  const hard = mode === 'hard'
  const soft = mode === '1' || mode === 'soft'

  try {
    if (hard) {
      try {
        // user pressed Hard Refresh — fetch upstream now, store, answer fresh
        const { value, updatedAt } = await getAirQuality(qs, (fn) => after(fn), { hard: true })
        return NextResponse.json(
          { ...value, analysis: enrich(value as RawPayload), refreshed: 'hard' },
          { status: 200, headers: { 'Cache-Control': NO_STORE, 'X-Aero-Refreshed': 'hard', 'X-Aero-Updated-At': String(updatedAt) } },
        )
      } catch {
        // upstream blip — the backend store still answers (never a dead end)
        const { value } = await getAirQuality(qs, (fn) => after(fn))
        return NextResponse.json(
          { ...value, analysis: enrich(value as RawPayload), refreshed: 'hard-fallback', refreshNote: 'Live fetch failed — serving the last stored snapshot while the background refresh retries.' },
          { status: 200, headers: { 'Cache-Control': NO_STORE, 'X-Aero-Refreshed': 'hard-fallback' } },
        )
      }
    }

    // served from the backend cache (memory/database); upstream Open-Meteo is
    // only awaited on a cold key, and stale copies revalidate in the
    // background AFTER the response is sent
    const { value } = await getAirQuality(qs, (fn) => after(fn), soft ? { refresh: true } : {})
    const headers: Record<string, string> = {
      'Cache-Control': soft ? NO_STORE : EDGE_CACHE,
      ...(soft ? { 'X-Aero-Refreshed': 'soft' } : {}),
    }
    return NextResponse.json(
      { ...value, analysis: enrich(value as RawPayload), ...(soft ? { refreshed: 'soft' } : {}) },
      { status: 200, headers },
    )
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Failed to load air quality' },
      { status: 502 },
    )
  }
}
