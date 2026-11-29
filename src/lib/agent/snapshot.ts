/**
 * @module agent/snapshot
 * The agent's live-data tool core: pulls the backend's stored/live snapshot
 * for one resolved place into an AgentAirSnapshot (current AQI, readings,
 * weather, trend, cleanest window, next-6h path, tomorrow mean) and exposes
 * the timezone-correct hour helpers (hourlyFallbackNow, shiftLocalHour) that
 * slice forecast windows in the LOCATION's own wall clock, never UTC. Pure
 * data shaping over data-store reads — one gentle upstream, no retry storm.
 */

import { getAirQuality } from '../data-store'
import { categoryFor } from '../aqi'

export interface AgentAirSnapshot {
  label: string
  aqi: number
  category: string
  dominant: string | null
  pollutants: string
  weather: string
  trend: string
  bestWindow: string | null
  dispersion: string
  next6h: Array<{ time: string; aqi: number }>
  tomorrowMean: number | null
  source: string
  /** set when served from the backend cache after the live read failed */
  stale?: boolean
}

/**
 * Pure + tested (timezone-correct forecast windows):
 *  - hourlyFallbackNow  — when a payload lacks localTime, the freshest hour
 *    that actually exists in the series IS "now" (both are local wall-clock).
 *  - shiftLocalHour — shifts a local "YYYY-MM-DDTHH" stamp by N hours with
 *    pure UTC arithmetic on the digits, so local strings stay comparable.
 */
export function hourlyFallbackNow(hourly: Array<{ time: string }>): string {
  for (let i = hourly.length - 1; i >= 0; i--) {
    const t = hourly[i]?.time?.slice(0, 13)
    if (t && t.length === 13) return t
  }
  return new Date().toISOString().slice(0, 13)
}

export function shiftLocalHour(localHour: string, hours: number): string {
  const t = Date.parse(`${localHour}:00:00Z`) + hours * 3_600_000
  return new Date(t).toISOString().slice(0, 13)
}

/** Pull the backend's stored/live snapshot for one resolved place. */
export async function agentSnapshotFor(place: { lat: number; lon: number; label: string; region: string }): Promise<AgentAirSnapshot | null> {
  const params = new URLSearchParams({
    lat: String(place.lat),
    lon: String(place.lon),
    name: place.label,
    region: place.region,
  })
  const { value } = await getAirQuality(params)
  const p = value as {
    aqi?: number
    category?: { label?: string }
    dominant?: { name?: string } | null
    pollutants?: Array<{ name: string; value: number | null; unit: string }>
    weather?: { temperature?: number | null; humidity?: number | null; windSpeed?: number | null }
    trend?: { direction?: string; deltaPct?: number }
    bestWindow?: { pretty?: string } | null
    analysis?: { dispersion?: { note?: string } }
    source?: { label?: string }
    localTime?: string
    hourly?: Array<{ time: string; aqi: number }>
  }
  if (!p || !Number.isFinite(p.aqi)) return null
  // Forecast windows are chosen in the LOCATION's own clock, not UTC:
  // Open-Meteo (timezone:'auto') stamps hourly[].time and localTime in local
  // wall-clock strings, so "now" must come from the payload's localTime —
  // comparing local strings against a UTC ISO hour shifted every Indian
  // forecast by 5.5 hours (audit P1 fix).
  const hourly = p.hourly ?? []
  const localNow = typeof p.localTime === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}/.test(p.localTime)
    ? p.localTime.slice(0, 13)
    : hourlyFallbackNow(hourly)
  const next6 = hourly.filter((h) => h.time.slice(0, 13) > localNow).slice(0, 6)
  const tomorrowStart = shiftLocalHour(localNow, 24)
  const tomorrowEnd = shiftLocalHour(localNow, 48)
  const tomorrowHours = hourly.filter((h) => {
    const hh = h.time.slice(0, 13)
    return hh >= tomorrowStart && hh < tomorrowEnd
  })
  const w = p.weather ?? {}
  return {
    label: `${place.label}${place.region ? `, ${place.region}` : ''}`,
    aqi: p.aqi as number,
    category: p.category?.label ?? categoryFor(p.aqi as number).label,
    dominant: p.dominant?.name ?? null,
    pollutants:
      (p.pollutants ?? [])
        .filter((x) => x.value != null)
        .map((x) => `${x.name} ${Math.round(x.value as number)}${x.unit}`)
        .join(', ') || 'not reported',
    weather:
      [
        w.temperature != null ? `${Math.round(w.temperature)}°C` : null,
        w.humidity != null ? `${w.humidity}% humidity` : null,
        w.windSpeed != null ? `wind ${w.windSpeed.toFixed(1)} km/h` : null,
      ]
        .filter(Boolean)
        .join(', ') || 'unavailable',
    trend: p.trend?.direction
      ? `${p.trend.direction} (${(p.trend.deltaPct ?? 0) > 0 ? '+' : ''}${p.trend.deltaPct ?? 0}% next 6h)`
      : 'stable',
    bestWindow: p.bestWindow?.pretty ?? null,
    dispersion: p.analysis?.dispersion?.note ?? '',
    next6h: next6.map((h) => ({ time: h.time.slice(11, 16), aqi: Math.round(h.aqi) })),
    tomorrowMean: tomorrowHours.length
      ? Math.round(tomorrowHours.reduce((t, h) => t + h.aqi, 0) / tomorrowHours.length)
      : null,
    source: p.source?.label ?? 'CPCB NAQI (0-500)',
  }
}
