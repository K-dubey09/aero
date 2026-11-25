import { NextRequest, NextResponse } from 'next/server'
import { callServiceHealed } from '@/lib/service-proxy'
import {
  whoExceedance, cigarettesPerDay, dispersionScore, planActivities,
  weeklyPattern, anomalies, contribution,
  type HourlyPoint, type WeatherNow,
} from '@/lib/analytics'
import type { PollutantKey } from '@/lib/aqi'

export const dynamic = 'force-dynamic'
// keep AQI loads comfortably inside any plan's function-timeout window
export const maxDuration = 60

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

  try {
    const { status, body } = await callServiceHealed<RawPayload | { error: string }>(`/air-quality?${qs}`)
    if ('error' in body) return NextResponse.json(body, { status })
    return NextResponse.json({ ...body, analysis: enrich(body) }, { status })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Failed to load air quality' },
      { status: 502 },
    )
  }
}
