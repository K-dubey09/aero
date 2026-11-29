/**
 * Pure helpers and shared types for the AeroGuard home page (page.tsx) —
 * no UI, no hooks, no side effects. Defines the `View` tab union, the
 * auto-refresh interval, the timeout-capped fetch wrapper used by the
 * loading/refresh pipelines, and the builder that flattens the live AQI
 * snapshot + family roster into the brief-card grounding input.
 */

import type { AirQualityData } from '@/lib/airq-types'
import type { MemberProfile } from '@/lib/health'
import type { BriefingInput } from '@/components/airq/brief-card'

export type View = 'dashboard' | 'forecast' | 'compare' | 'health' | 'insights'

export const REFRESH_MS = 10 * 60 * 1000

/** fetch with a hard client timeout — a stalled response can't hang the UI forever */
export async function fetchCapped(url: string, ms = 22_000): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    return await fetch(url, { signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** Flatten the live snapshot and family roster into the brief-card input. */
export function buildBriefingInput(data: AirQualityData | null, members: MemberProfile[]): BriefingInput | null {
  if (!data) return null
  const p = data.pollutants
  return {
    location: `${data.city.name}${data.city.region ? ', ' + data.city.region : ''}`,
    aqi: data.aqi,
    category: data.category.label,
    dominant: data.dominant?.name ?? 'unknown',
    readings: p
      .filter((x): x is typeof x & { value: number } => x.value != null)
      .map((x) => `${x.name} ${x.key === 'co' ? x.value.toFixed(1) : Math.round(x.value)}${x.unit}`)
      .join(', '),
    weather: [
      data.weather.temperature != null ? `${Math.round(data.weather.temperature)}°C` : null,
      data.weather.humidity != null ? `${data.weather.humidity}% RH` : null,
      data.weather.windSpeed != null ? `wind ${data.weather.windSpeed.toFixed(1)} km/h` : null,
      data.weather.precipitation != null && data.weather.precipitation > 0 ? 'rain falling' : 'no rain',
    ].filter(Boolean).join(', '),
    dispersion: data.analysis.dispersion.note,
    trend: `${data.trend.direction} (${data.trend.deltaPct > 0 ? '+' : ''}${data.trend.deltaPct}% vs past 6h)`,
    bestWindow: data.bestWindow?.pretty ?? null,
    past24h: (() => {
      const p = data.hourly.slice(Math.max(0, data.nowIndex - 24), data.nowIndex + 1).filter((h) => h.aqi != null)
      if (!p.length) return 'mean AQI unavailable (no readings)'
      return `mean AQI ${Math.round(p.reduce((s, h) => s + (h.aqi as number), 0) / p.length)}`
    })(),
    next24h: (() => {
      const f = data.hourly.slice(data.nowIndex + 1, data.nowIndex + 25).filter((h) => h.aqi != null)
      if (!f.length) return 'unavailable'
      const mean = Math.round(f.reduce((s, h) => s + (h.aqi as number), 0) / f.length)
      const max = Math.max(...f.map((h) => h.aqi as number))
      return `mean ${mean}, peak ${max}`
    })(),
    weekly: data.analysis.weekly.peakNote,
    whoNote: (() => {
      const w = data.analysis.who.filter((x) => x.ratio != null).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))[0]
      return w && w.ratio != null ? `${w.name} at ${w.ratio.toFixed(1)}× the WHO guideline` : ''
    })(),
    activities: data.analysis.activities.map((a) => `${a.key} ${a.verdictLabel}`).join(', '),
    members: members.length
      ? members.map((m) => `${m.name} (${m.ageGroup}${m.conditions && m.conditions !== 'none' ? ', ' + m.conditions.split(',').join(', ') : ''}${m.locLabel ? `, at ${m.locLabel === 'My location' ? 'your location' : m.locLabel}` : ''}, ~${m.outdoorHours ?? 2}h outdoors)`).join('; ')
      : undefined,
  }
}
