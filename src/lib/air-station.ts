/**
 * CPCB ground-monitor ingestion (station-first AQI).
 *
 * The satellite-assimilated CAMS model grid (Open-Meteo) systematically
 * under-estimates NCR winter smog — e.g. on 2026-11-27 09:30 IST it read
 * PM2.5 184 µg/m³ (CPCB AQI 349) at Crossing Republik while the real
 * monitor there measured ~3x that. That gap is the whole reason the
 * dashboard once said 360 while aqi.in said 572 and weather.com said 240.
 *
 * Fix: fetch the nearest real monitor and feed the RAW concentrations
 * (µg/m³) through our own CPCB breakpoint engine. The headline number then
 * comes from a real sensor, while the official CPCB 0-500 scale stays
 * intact (WAQI's own `aqi` field is US-EPA based and is deliberately
 * ignored).
 *
 * Two sources, in priority order:
 *   1. data.gov.in CPCB CAAQMS feed (src/lib/cpcb-server.ts) — the official
 *      CPCB publication, keyless by default, monitor pinned by geocoded
 *      coordinates within 25 km, official city average beyond it.
 *   2. WAQI (aqicn.org) nearest-monitor feed — optional, only when a token
 *      is configured (WAQI_API_KEY / AQICN_API_KEY / WAQI_TOKEN); free
 *      token takes ~2 minutes to get at https://aqicn.org/api/
 *
 * Without any source the app transparently falls back to the CAMS model
 * estimate, clearly labelled in the UI.
 */

import { computeAqi, categoryFor, type PollutantKey } from './aqi'
import { officialForCoords } from './cpcb-server'
import { beyondCpcbIndex, type OfficialAqi } from './cpcb'

const TOKEN_KEYS = ['WAQI_API_KEY', 'AQICN_API_KEY', 'WAQI_TOKEN'] as const

export function stationToken(): string | null {
  for (const k of TOKEN_KEYS) {
    const v = process.env[k]
    if (v && v.trim()) return v.trim()
  }
  return null
}

export function stationEnabled(): boolean {
  return stationToken() != null
}

// ------------------------------------------------------------------ cache

interface CacheEntry { data: StationReading | null; ts: number }
const CACHE = new Map<string, CacheEntry>()
const INFLIGHT = new Map<string, Promise<StationReading | null>>()
const TTL_STATION = 5 * 60 * 1000

function cellKey(lat: number, lon: number): string {
  return `waqi:${lat.toFixed(2)},${lon.toFixed(2)}`
}

export function __clearStationCache() {
  CACHE.clear()
  INFLIGHT.clear()
}

// ------------------------------------------------------------------ types

interface WaqiResponse {
  status: 'ok' | 'error' | 'nugget'
  data?: {
    aqi?: number // US-EPA based — ignored on purpose
    time?: { iso?: string; s?: string; v?: number; tz?: string }
    station?: { name?: string; time?: string }
    city?: { name?: string; geo?: [number, number] | string[] }
    attributions?: Array<{ name?: string; url?: string }>
    iaqi?: Record<string, { v?: number } | undefined>
  }
}

export interface StationReading {
  aqi: number // CPCB India AQI computed from raw concentrations
  category: { label: string; hex: string; glow: string; summary: string }
  dominant: { key: PollutantKey; name: string } | null
  pollutants: Partial<Record<PollutantKey, number>>
  subIndices: Partial<Record<PollutantKey, number>>
  /** CPCB index officially tops out at 500 — true when raw readings exceed the top breakpoints */
  beyondIndex: boolean
  stationName: string
  attribution: string
  observedAt: string | null
}

// ------------------------------------------------------------------ unit handling

/**
 * WAQI raw values are µg/m³ for the particulates and gases, but CO arrives
 * inconsistently (mg/m³ on most CPCB stations, µg/m³ on some feeds). Our CPCB
 * engine takes CO in mg/m³ (breakpoints 0-60 mg/m³). Anything above 60 can
 * only be µg/m³ — convert it; a sub-60 value is safely interpreted as mg/m³
 * because 60 µg/m³ of CO is 0.06 mg/m³ (negligible, sub-index ≈ 3).
 */
export function normalizeCo(raw: number | null | undefined): number | null {
  if (raw == null || !Number.isFinite(raw) || raw < 0) return null
  return raw > 60 ? raw / 1000 : raw
}

/** CPCB index range check — true when a raw concentration passes the last breakpoint. */
export { beyondCpcbIndex } from './cpcb'

// ------------------------------------------------------------------ fetch

const FIELD_TO_KEY: Record<string, PollutantKey> = {
  pm25: 'pm25', pm10: 'pm10', no2: 'no2', so2: 'so2', o3: 'o3', nh3: 'nh3',
}

export function parseWaqi(json: WaqiResponse, lat: number, lon: number): StationReading | null {
  const d = json.data
  if (json.status !== 'ok' || !d) return null
  const iaqi = d.iaqi ?? {}

  const pollutants: Partial<Record<PollutantKey, number>> = {}
  for (const [field, key] of Object.entries(FIELD_TO_KEY)) {
    const v = iaqi[field]?.v
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) pollutants[key] = v
  }
  const co = normalizeCo(iaqi.co?.v)
  if (co != null) pollutants.co = co
  // A headline without PM2.5/PM10 is useless in India — treat as miss
  if (pollutants.pm25 == null && pollutants.pm10 == null) return null

  const { aqi, dominant, subIndices } = computeAqi(pollutants)
  if (!aqi) return null

  const attributions = (d.attributions ?? []).map((a) => a.name).filter(Boolean) as string[]
  const stationName = (d.station?.name || d.city?.name || 'nearest CPCB monitor')
    .replace(/\s*[-–]\s*(aqicn|waqi).*$/i, '')
    .trim()
  const attribution = attributions.slice(0, 2).join(' · ') || 'WAQI (aqicn.org)'

  // sanity: the station should actually be near the requested point when the
  // feed tells us where it is — otherwise fall back to the model grid
  const geo = Array.isArray(d.city?.geo) ? d.city.geo.map(Number) : []
  if (geo.length === 2 && geo.every(Number.isFinite)) {
    const [gLat, gLon] = geo
    const dk = Math.hypot((gLat - lat) * 111, (gLon - lon) * 91)
    if (dk > 40) return null
  }

  return {
    aqi,
    category: categoryFor(aqi),
    dominant: dominant ? { key: dominant, name: dominant.toUpperCase() } : null,
    pollutants,
    subIndices,
    beyondIndex: beyondCpcbIndex(pollutants),
    stationName,
    attribution,
    observedAt: d.time?.iso ?? (typeof d.time?.v === 'number' ? new Date(d.time.v * 1000).toISOString() : null),
  }
}

/**
 * Official CPCB snapshot → StationReading (the contract air-data-core merges).
 * Pure and testable.
 */
export function officialToReading(official: OfficialAqi): StationReading {
  const pollutants: Partial<Record<PollutantKey, number>> = {}
  const subIndices: Partial<Record<PollutantKey, number>> = {}
  for (const p of official.pollutants) {
    pollutants[p.key] = p.avg
    if (p.subIndex != null) subIndices[p.key] = p.subIndex
  }
  return {
    aqi: official.aqi,
    category: categoryFor(official.aqi),
    dominant: official.dominantKey ? { key: official.dominantKey, name: official.dominant ?? official.dominantKey.toUpperCase() } : null,
    pollutants,
    subIndices,
    beyondIndex: beyondCpcbIndex(pollutants),
    stationName: official.station,
    attribution: `CPCB CAAQMS · data.gov.in${official.stationKm != null ? ` · ${official.stationKm} km` : ''}`,
    observedAt: official.updatedAt,
  }
}

/**
 * Nearest-station CPCB reading — data.gov.in CPCB feed first (keyless,
 * official publication), WAQI token feed as fallback. Returns null when no
 * usable monitor reading exists — callers fall back to the model.
 */
export async function fetchNearestStation(lat: number, lon: number): Promise<StationReading | null> {
  try {
    const official = await officialForCoords(lat, lon)
    if (official) return officialToReading(official)
  } catch { /* fail-soft — WAQI / model still cover the point */ }
  return fetchWaqiStation(lat, lon)
}

/**
 * WAQI nearest-station CPCB reading (fallback source; requires a token).
 */
export async function fetchWaqiStation(lat: number, lon: number): Promise<StationReading | null> {
  const token = stationToken()
  if (!token) return null

  const key = cellKey(lat, lon)
  const hit = CACHE.get(key)
  if (hit && Date.now() - hit.ts < TTL_STATION) return hit.data

  const running = INFLIGHT.get(key)
  if (running) return running

  const job = (async (): Promise<StationReading | null> => {
    const url = `https://api.waqi.info/feed/geo:${lat.toFixed(4)};${lon.toFixed(4)}/?token=${encodeURIComponent(token)}`
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' })
      if (!res.ok) throw new Error(`WAQI error ${res.status}`)
      const json = (await res.json()) as WaqiResponse
      return parseWaqi(json, lat, lon)
    } catch {
      return null // fail-soft: model estimate keeps working
    }
  })()

  INFLIGHT.set(key, job)
  try {
    const value = await job
    CACHE.set(key, { data: value, ts: Date.now() })
    return value
  } finally {
    INFLIGHT.delete(key)
  }
}
