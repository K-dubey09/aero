/**
 * @module telegram/snapshot
 * Grounded air-quality context for bot answers. Reads the backend's own data
 * store (never the upstream) into an AirSnapshot; on transient failure
 * retries once (snapshotWithRetry) and finally serves a clearly labeled stale
 * copy straight from the DataCache row (staleSnapshotFor) — an AQI answer that
 * states its age beats a capability dump. Also renders the line-oriented
 * liveDataBlock that grounds NLP/SLM answers.
 */

import { db, ensureSchema } from '../db'
import { categoryFor } from '../aqi'
import { getAirQuality, airCacheKey } from '../data-store'
import type { ResolvedPlace } from './place'
/* ------------------------------------------------------------ grounded context */

export interface AirSnapshot {
  label: string
  aqi: number
  /** the location's LOCAL wall-clock "now" ("YYYY-MM-DDTHH") from the payload —
   *  forecast windows are computed in THIS clock, never UTC (v4.6 audit fix) */
  localTime?: string
  category: string
  dominant: string | null
  pollutants: string
  weather: string
  trend: string
  bestWindow: string | null
  dispersion: string
  sourceLabel: string
  hourly: Array<{ time: string; aqi: number | null }>
  daily: Array<{ date: string; label: string; aqi: number | null; max: number | null; isPast: boolean }>
  /** true when served from the backend cache after the live read failed — grounded, but labeled */
  stale?: boolean
  /** minutes since the cached snapshot was written (stale answers only) */
  cachedAgeMin?: number
}

/** Reads the backend's own store (never the upstream) for one place. */
export async function snapshotFor(place: ResolvedPlace): Promise<AirSnapshot | null> {
  const params = new URLSearchParams({
    lat: String(place.lat),
    lon: String(place.lon),
    name: place.label,
    region: place.region,
  })
  const { value } = await getAirQuality(params)
  const p = value as {
    aqi: number
    category: { label: string }
    dominant?: { name?: string } | null
    pollutants: Array<{ name: string; value: number | null; unit: string }>
    weather: { temperature: number | null; humidity: number | null; windSpeed: number | null; windDirection: number | null }
    trend: { direction: string; deltaPct: number }
    bestWindow?: { pretty: string } | null
    analysis?: { dispersion?: { note?: string } }
    source?: { label?: string }
    localTime?: string
    hourly: Array<{ time: string; aqi: number | null }>
    daily: Array<{ date: string; label: string; aqi: number | null; max: number | null; isPast: boolean }>
    city?: { name?: string }
  }
  if (!p || !Number.isFinite(p.aqi)) return null
  const w = p.weather ?? {}
  return {
    label: `${place.label}${place.region ? `, ${place.region}` : ''}`,
    aqi: p.aqi,
    category: p.category?.label ?? categoryFor(p.aqi).label,
    dominant: p.dominant?.name ?? null,
    pollutants: (p.pollutants ?? [])
      .filter((x) => x.value != null)
      .map((x) => `${x.name} ${Math.round(x.value as number)}${x.unit}`)
      .join(', ') || 'not reported',
    weather: [
      w.temperature != null ? `${Math.round(w.temperature)}°C` : null,
      w.humidity != null ? `${w.humidity}% humidity` : null,
      w.windSpeed != null ? `wind ${w.windSpeed.toFixed(1)} km/h` : null,
    ].filter(Boolean).join(', ') || 'unavailable',
    trend: p.trend
      ? `${p.trend.direction} (${p.trend.deltaPct > 0 ? '+' : ''}${p.trend.deltaPct}% next 6h)`
      : 'stable',
    bestWindow: p.bestWindow?.pretty ?? null,
    dispersion: p.analysis?.dispersion?.note ?? '',
    sourceLabel: p.source?.label ?? 'CPCB NAQI (0-500)',
    localTime: typeof p.localTime === 'string' ? p.localTime : undefined,
    hourly: (p.hourly ?? []).map((h) => ({ time: h.time, aqi: h.aqi })),
    daily: (p.daily ?? []).map((d) => ({ date: d.date, label: d.label, aqi: d.aqi, max: d.max, isPast: d.isPast })),
  }
}

/**
 * Last-resort grounding: when the live read fails but the backend's own
 * DataCache still holds an earlier snapshot for this place, serve it clearly
 * labeled as cached — an AQI answer that says its age beats a capability
 * dump. Parses the cache row directly (no upstream call, no refresh storm).
 */
export async function staleSnapshotFor(place: ResolvedPlace): Promise<AirSnapshot | null> {
  try {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key: airCacheKey(place.lat, place.lon) } })
    if (!row) return null
    const ageMin = Math.round((Date.now() - Date.parse(row.updatedAt)) / 60_000)
    if (!Number.isFinite(ageMin) || ageMin < 0 || ageMin > 24 * 60) return null
    const p = JSON.parse(row.payload) as {
      aqi?: number
      category?: { label?: string }
      dominant?: { name?: string } | null
      pollutants?: Array<{ name: string; value: number | null; unit: string }>
      weather?: { temperature?: number | null; humidity?: number | null; windSpeed?: number | null }
      trend?: { direction?: string; deltaPct?: number }
      bestWindow?: { pretty?: string } | null
      analysis?: { dispersion?: { note?: string } }
      source?: { label?: string }
      hourly?: Array<{ time: string; aqi: number }>
      daily?: Array<{ date: string; label: string; aqi: number; max: number; isPast: boolean }>
    }
    if (!Number.isFinite(p?.aqi)) return null
    const w = p.weather ?? {}
    return {
      label: `${place.label}${place.region ? `, ${place.region}` : ''}`,
      aqi: p.aqi as number,
      category: p.category?.label ?? categoryFor(p.aqi as number).label,
      dominant: p.dominant?.name ?? null,
      pollutants: (p.pollutants ?? [])
        .filter((x) => x.value != null)
        .map((x) => `${x.name} ${Math.round(x.value as number)}${x.unit}`)
        .join(', ') || 'not reported',
      weather: [
        w.temperature != null ? `${Math.round(w.temperature)}°C` : null,
        w.humidity != null ? `${w.humidity}% humidity` : null,
        w.windSpeed != null ? `wind ${w.windSpeed.toFixed(1)} km/h` : null,
      ].filter(Boolean).join(', ') || 'unavailable',
      trend: p.trend?.direction
        ? `${p.trend.direction} (${(p.trend.deltaPct ?? 0) > 0 ? '+' : ''}${p.trend.deltaPct ?? 0}% next 6h)`
        : 'stable',
      bestWindow: p.bestWindow?.pretty ?? null,
      dispersion: p.analysis?.dispersion?.note ?? '',
      sourceLabel: p.source?.label ?? 'CPCB NAQI (0-500)',
      hourly: (p.hourly ?? []).map((h) => ({ time: h.time, aqi: h.aqi })),
      daily: (p.daily ?? []).map((d) => ({ date: d.date, label: d.label, aqi: d.aqi, max: d.max, isPast: d.isPast })),
      stale: ageMin >= 15,
      cachedAgeMin: ageMin,
    }
  } catch {
    return null
  }
}

/**
 * Live read with ONE gentle retry — a single upstream blip (Open-Meteo burst
 * 429, momentary DNS hiccup) must not turn a grounded answer into a degraded
 * "can't reach" reply. The kv-cache has no negative caching, so a retry after
 * a short pause genuinely re-fetches.
 */
export async function snapshotWithRetry(place: ResolvedPlace, attempts = 2): Promise<AirSnapshot | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const snap = await snapshotFor(place)
      if (snap) return snap
    } catch { /* transient upstream error — retry once */ }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1200))
  }
  return null
}

export function liveDataBlock(s: AirSnapshot): string {
  const ageNote = s.stale && s.cachedAgeMin ? ` (cached, ${s.cachedAgeMin} min old)` : ''
  const lines = [
    `Location: ${s.label}${ageNote}`,
    `Current AQI (CPCB 0-500): ${s.aqi} — category "${s.category}"`,
    s.dominant ? `Dominant pollutant: ${s.dominant}` : null,
    `Readings: ${s.pollutants}`,
    `Weather now: ${s.weather}`,
    `Next-hours trend: ${s.trend}`,
    s.bestWindow ? `Cleanest 3-hour window ahead: ${s.bestWindow}` : null,
    s.dispersion ? `Atmosphere: ${s.dispersion}` : null,
    `Headline source: ${s.sourceLabel}`,
  ].filter(Boolean)
  return lines.join('\n')
}
