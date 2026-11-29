/**
 * AeroGuard air-data core — the ONLY module that talks to Open-Meteo.
 *
 * Routes never call this directly: src/lib/data-store.ts wraps it with the
 * two-tier kv-cache (memory + SQLite) so users are always served from the
 * backend's own data and upstream APIs are touched only by scheduled
 * background refreshes (stale-while-revalidate / cron warm-up).
 *
 * In-memory caching mirrors the mini-service: 10 min for air data, 24 h for
 * geocoding.
 */
import {
  CITIES, findCity, computeAqi, categoryForNullable, nearestCity, POLLUTANT_META,
  cpcbWindowed, CPCB_MIN_24H, CPCB_MIN_8H,
  type PollutantKey, type CityDef, type SeriesPoint,
} from './aqi'
import { fetchNearestStation, beyondCpcbIndex } from './air-station'
import { getCityFeed } from './cpcb-server'
import { cityAverageAqi, feedCityName, type OfficialAqi } from './cpcb'

// ------------------------------------------------------------------ cache

interface CacheEntry { data: unknown; ts: number }
const CACHE = new Map<string, CacheEntry>()

function cacheGet<T>(key: string, ttlMs: number): T | null {
  const hit = CACHE.get(key)
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data as T
  if (hit) CACHE.delete(key)
  return null
}
function cacheSet(key: string, data: unknown) {
  if (CACHE.size > 300) {
    const oldest = [...CACHE.entries()].sort((a, b) => a[1].ts - b[1].ts).slice(0, 50)
    for (const [k] of oldest) CACHE.delete(k)
  }
  CACHE.set(key, { data, ts: Date.now() })
}

const TTL_AQ = 10 * 60 * 1000
const TTL_COMPARE = 10 * 60 * 1000
const TTL_GEO = 24 * 60 * 60 * 1000
const TTL_REVERSE_GEO = 24 * 60 * 60 * 1000

/**
 * Fetch JSON with a hard timeout and one fast retry.
 *
 * Cold serverless functions and Open-Meteo occasionally stall — the old code
 * waited up to 15-20s with NO retry, which on Vercel meant the request died
 * (504) before any recovery attempt. Timeouts are now short enough to leave
 * room for a retry inside any platform's function limit.
 */
async function fetchJsonWithRetry<T>(url: string, timeoutMs: number, errorLabel: string, retries = 1): Promise<T> {
  let lastErr: unknown = new Error(`${errorLabel} request failed`)
  let backoffMs = 400
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, backoffMs))
    let res: Response
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      lastErr = e
      backoffMs = 400
      continue // network-level failure (timeout / DNS / reset) → retry once
    }
    if (res.ok) return (await res.json()) as T
    // 4xx (bad params) can never succeed — fail fast, no retry; 429/5xx → retry
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      throw new Error(`${errorLabel} error ${res.status}`)
    }
    // rate limits need a longer pause than plain server errors
    backoffMs = res.status === 429 ? 1600 : 400
    lastErr = new Error(`${errorLabel} error ${res.status}`)
  }
  throw lastErr
}

// ------------------------------------------------------------------ types

interface OpenMeteoAirResponse {
  current?: Record<string, number | string | null>
  hourly?: { time: string[] } & Record<string, (number | null)[] | undefined>
  /** seconds the location's local time is ahead of UTC (timezone: 'auto') — used to age readings correctly */
  utc_offset_seconds?: number
  error?: boolean
  reason?: string
}

interface OpenMeteoWeatherResponse {
  current?: Record<string, number | string | null>
  daily?: { time?: string[]; sunrise?: string[]; sunset?: string[] } & Record<string, unknown>
  error?: boolean
  reason?: string
}

// ------------------------------------------------------------------ constants

/** A reading older than this is labelled stale in the UI and AERO's answers
 *  (audit requirement: staleness must be visible, never silent). */
export const STALE_DATA_MINUTES = 90

export interface HourlyRow {
  /** null = that hour had no valid readings — a gap in the chart, never zero */
  time: string; aqi: number | null; pm25: number | null; pm10: number | null
  no2: number | null; o3: number | null; so2: number | null; co: number | null; nh3: number | null
}

export interface CompareRow {
  id: string; name: string; region: string; lat: number; lon: number
  /** null = no valid readings for this city right now (rendered as No Data, sorted last) */
  aqi: number | null; category: { label: string; hex: string }
  dominant: string | null; pm25: number | null; pm10: number | null
  /** 'cpcb-ground' when an official monitor value exists for this city */
  aqiSource?: 'cpcb-ground' | 'model'
  /** the CAMS model-grid value alone (shown for transparency) */
  modelAqi?: number | null
  /** when this row's values were observed (official feed instant or model hour) */
  observedAt?: string | null
}

export interface GeoResult {
  id: string
  name: string
  region: string
  country: string
  lat: number
  lon: number
  population: number
  kind: string
}

const FIELD_MAP: Record<string, PollutantKey> = {
  pm2_5: 'pm25', pm10: 'pm10', nitrogen_dioxide: 'no2',
  sulphur_dioxide: 'so2', carbon_monoxide: 'co', ozone: 'o3', ammonia: 'nh3',
}

function normalize(key: PollutantKey, value: number): number {
  return key === 'co' ? value / 1000 : value
}

function readHour(row: Record<string, number | null>): Partial<Record<PollutantKey, number>> {
  const readings: Partial<Record<PollutantKey, number>> = {}
  for (const [field, key] of Object.entries(FIELD_MAP)) {
    const v = row[field]
    if (v != null) readings[key] = normalize(key, v)
  }
  return readings
}

async function fetchAir(lat: number, lon: number, pastDays: number, forecastDays: number): Promise<OpenMeteoAirResponse> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,ammonia',
    hourly: 'pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,ammonia',
    past_days: String(pastDays),
    forecast_days: String(forecastDays),
    timezone: 'auto',
  })
  return fetchJsonWithRetry<OpenMeteoAirResponse>(
    `https://air-quality-api.open-meteo.com/v1/air-quality?${params}`,
    8000,
    'Open-Meteo air',
  )
}

async function fetchWeather(lat: number, lon: number): Promise<OpenMeteoWeatherResponse> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,precipitation,weather_code',
    daily: 'sunrise,sunset',
    forecast_days: '2',
    timezone: 'auto',
  })
  return fetchJsonWithRetry<OpenMeteoWeatherResponse>(
    `https://api.open-meteo.com/v1/forecast?${params}`,
    8000,
    'Open-Meteo weather',
  )
}

// ------------------------------------------------------------------ reverse geocoding (hyperlocal naming)

interface ReverseGeo { name: string; region: string }

/**
 * Names an arbitrary GPS coordinate precisely — "Vaishali, Uttar Pradesh"
 * instead of "near Delhi". Uses OSM Nominatim server-side (free, no key),
 * cached per ~1 km cell for 24 h with in-flight de-duplication to respect
 * the 1 req/s usage policy. Fail-soft: null → caller falls back to the
 * nearest monitored city.
 */
const REVERSE_INFLIGHT = new Map<string, Promise<ReverseGeo | null>>()

async function reverseGeocode(lat: number, lon: number): Promise<ReverseGeo | null> {
  const key = `rg:${lat.toFixed(2)},${lon.toFixed(2)}`
  const cached = cacheGet<ReverseGeo | null>(key, TTL_REVERSE_GEO)
  if (cached !== null || CACHE.has(key)) return cached

  const inflight = REVERSE_INFLIGHT.get(key)
  if (inflight) return inflight

  const job = (async (): Promise<ReverseGeo | null> => {
    const url = `https://nominatim.openstreetmap.org/reverse?${new URLSearchParams({
      format: 'jsonv2', lat: String(lat), lon: String(lon), zoom: '16', addressdetails: '1', 'accept-language': 'en',
    })}`
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'AeroGuard-AI/2.3 (air-quality dashboard)', 'Accept-Language': 'en' },
        signal: AbortSignal.timeout(6000),
      })
      if (!res.ok) throw new Error(`Nominatim error ${res.status}`)
      const json = (await res.json()) as { address?: Record<string, string> }
      const a = json.address ?? {}
      const name =
        a.neighbourhood || a.suburb || a.quarter || a.city_district ||
        a.village || a.town || a.hamlet || a.county || a.city || null
      if (!name) return null
      const region = a.state || a.state_district || ''
      return { name, region }
    } catch {
      return null
    }
  })()

  REVERSE_INFLIGHT.set(key, job)
  try {
    const value = await job
    // cache even the null result so a dead upstream isn't hammered
    cacheSet(key, value)
    return value
  } finally {
    REVERSE_INFLIGHT.delete(key)
  }
}

// ------------------------------------------------------------------ helpers

function dayLabel(isoLocal: string): string {
  const d = new Date(isoLocal + ':00')
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })
}

function hhmm(isoLocal: string): string {
  return isoLocal.slice(11, 16)
}

function trendOf(hourly: Array<{ time: string; aqi: number | null }>, nowIso: string) {
  const pastSlice = hourly.filter((h) => h.time <= nowIso && h.aqi != null).slice(-6)
  const futSlice = hourly.filter((h) => h.time > nowIso && h.aqi != null).slice(0, 6)
  if (!pastSlice.length || !futSlice.length) {
    return { direction: 'stable' as const, deltaPct: 0, pastMean: null, nextMean: null }
  }
  const p = pastSlice.reduce((s, h) => s + (h.aqi as number), 0) / pastSlice.length
  const f = futSlice.reduce((s, h) => s + (h.aqi as number), 0) / futSlice.length
  const deltaPct = p > 0 ? Math.round(((f - p) / p) * 100) : 0
  const direction = f < p * 0.9 ? 'improving' as const : f > p * 1.1 ? 'worsening' as const : 'stable' as const
  return {
    direction,
    deltaPct,
    pastMean: Math.round(p),
    nextMean: Math.round(f),
  }
}

// ------------------------------------------------------------------ /air-quality

/**
 * Why the dashboard can legitimately disagree with aqi.in / weather.com —
 * three different sources, scales, windows and points. Shown verbatim in the
 * dashboard's data-source tooltip.
 */
const CROSS_CHECK_STATION = [
  'aqi.in / CPCB bulletins read the same ground monitors — in severe episodes some platforms extrapolate past the official 500 cap (that is what a 572 means).',
  'Global weather apps usually show the US EPA index on 24-hour city-wide averages — a different scale and a different window, so 240 there can mean the same air as ~350 here.',
  'This dashboard always uses the official CPCB National AQI (0–500) for your exact point: live monitor readings for the headline, CAMS for the hourly forecast.',
]
const CROSS_CHECK_MODEL = [
  'No ground monitor covers this exact point right now, so the headline is a satellite-assimilated CAMS model estimate (Open-Meteo).',
  'Models systematically under-estimate peak smog: during severe episodes real monitors can read 1.5–3× higher.',
  'This dashboard always uses the official CPCB National AQI (0–500); weather apps often show the US EPA scale instead, which numbers lower for the same air.',
]

export function resolveLocation(cityId: string | null, latRaw: string | null, lonRaw: string | null): { lat: number; lon: number; city: CityDef; km: number | null } {
  if (latRaw != null && lonRaw != null) {
    const lat = Number(latRaw)
    const lon = Number(lonRaw)
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      const { city, km } = nearestCity(lat, lon)
      return { lat, lon, city, km }
    }
  }
  const city = (cityId != null && findCity(cityId)) || CITIES[0]
  return { lat: city.lat, lon: city.lon, city, km: null }
}

export async function buildAirQuality(params: URLSearchParams) {
  const { lat, lon, city, km } = resolveLocation(
    params.get('city'),
    params.get('lat'),
    params.get('lon'),
  )
  const customName = params.get('name')
  const customRegion = params.get('region')
  // a real place name chosen by the user (geocode search); GPS picks send
  // "My location" and rely on server-side reverse geocoding for precision
  const namedCustom =
    customName && customName.trim() && customName.trim() !== 'My location'
      ? customName.trim().slice(0, 80)
      : null
  const namedRegion =
    customRegion && customRegion.trim() && customRegion.trim() !== 'My location'
      ? customRegion.trim().slice(0, 80)
      : null

  const cacheKey = `aq:${lat.toFixed(2)},${lon.toFixed(2)}`
  const cached = cacheGet(cacheKey, TTL_AQ)
  if (cached) {
    // refresh the label so a renamed/custom location still reads correctly;
    // unnamed GPS points reuse the cached reverse-geocoded locality name
    const data = JSON.parse(JSON.stringify(cached)) as {
      city?: { id?: string; name?: string; region?: string; lat?: number; lon?: number; isCustom?: boolean; nearestKm?: number | null }
    } & Record<string, unknown>
    const cachedCity = data.city ?? {}
    data.city = {
      id: city.id,
      name: namedCustom || cachedCity.name || city.name,
      region: namedCustom
        ? (namedRegion ?? cachedCity.region ?? city.region)
        : (cachedCity.region ?? city.region),
      lat,
      lon,
      isCustom: customName != null || km != null,
      nearestKm: km,
    }
    return data
  }

  const [om, w, rg] = await Promise.all([
    fetchAir(lat, lon, 7, 5),
    fetchWeather(lat, lon).catch(() => null),
    // hyperlocal naming: resolve GPS coords to the actual locality
    // ("Vaishali, Uttar Pradesh", not "near Delhi") unless a name was provided
    namedCustom ? Promise.resolve(null) : reverseGeocode(lat, lon),
  ])
  if (om.error) throw new Error(om.reason ?? 'Upstream air-quality error')

  const cur = om.current ?? {}
  const hr = om.hourly ?? { time: [] }
  const times: string[] = hr.time ?? []
  if (!times.length) throw new Error('No data available for this location.')

  // current conditions
  const curReadings: Partial<Record<PollutantKey, number>> = {}
  for (const [field, key] of Object.entries(FIELD_MAP)) {
    const v = cur[field]
    if (typeof v === 'number' && Number.isFinite(v)) curReadings[key] = normalize(key, v)
  }

  // -------- station-first AQI: real CPCB monitor overrides the model grid
  // (CAMS under-estimates NCR winter smog — e.g. 2026-11-27 09:30 IST it read
  // PM2.5 184 µg/m³ at Crossing Republik while the monitor measured ~3x that.
  // The official data.gov.in CPCB feed serves the actual CPCB/SPCB stations;
  // raw µg/m³ go through OUR CPCB engine — scale stays official, only the
  // source improves.)
  const station = await fetchNearestStation(lat, lon)

  // -------- CPCB averaging windows on the model path: when no monitor covers
  // this point, the headline uses the official windows (24 h for PM2.5/PM10/
  // NO2/SO2/NH3, 8 h for CO/O3, with minimum-data rules) instead of raw hourly
  // values — the same convention a station bulletin follows, so the index no
  // longer swings with every hour of model output. A monitor in range keeps
  // its own ground values (ground truth always wins).
  const nowIdxPre = times.findIndex(
    (t) => t.slice(0, 13) === (typeof cur.time === 'string' ? cur.time : times[times.length - 1]).slice(0, 13),
  )
  const winIdx = nowIdxPre >= 0 ? nowIdxPre : times.length - 1
  const series: SeriesPoint[] = times.map((t, i) => {
    const row: Record<string, number | null> = {}
    for (const field of Object.keys(FIELD_MAP)) row[field] = (hr[field]?.[i] ?? null) as number | null
    return { time: t, readings: readHour(row) }
  })
  const win = cpcbWindowed(series, winIdx)
  const modelBasis: Partial<Record<PollutantKey, number>> = { ...curReadings }
  for (const key of Object.keys(win.readings) as PollutantKey[]) {
    const min = key === 'co' || key === 'o3' ? CPCB_MIN_8H : CPCB_MIN_24H
    if ((win.coverage[key] ?? 0) >= min && win.readings[key] != null) {
      modelBasis[key] = win.readings[key]
    }
  }
  const merged: Partial<Record<PollutantKey, number>> = { ...curReadings, ...(station?.pollutants ?? modelBasis) }
  const { aqi: headlineAqi, dominant, subIndices } = computeAqi(merged)
  const aqi = headlineAqi
  const category = categoryForNullable(aqi)
  const beyondIndex = beyondCpcbIndex(merged)

  const pollutantKeys: PollutantKey[] = ['pm25', 'pm10', 'no2', 'so2', 'co', 'o3', 'nh3']
  const pollutants = pollutantKeys.map((key) => ({
    key,
    name: POLLUTANT_META[key].name,
    full: POLLUTANT_META[key].full,
    unit: POLLUTANT_META[key].unit,
    value: merged[key] ?? null,
    subIndex: subIndices[key] ?? null,
    who: POLLUTANT_META[key].who > 0 ? POLLUTANT_META[key].who : null,
  }))

  // data-completeness telemetry — a partial sub-index set or an old reading
  // must never pass for full-spectrum safety (CPCB stations drop sensors)
  const availablePollutants = pollutantKeys.filter((k) => merged[k] != null)
  const missingPollutants = pollutantKeys.filter((k) => merged[k] == null)
  // reading age: the monitor's own observation when a station is in range,
  // otherwise the model hour — converted to UTC with the location's offset
  // (Open-Meteo stamps `current.time` in the location's LOCAL wall clock)
  const offsetSec = typeof om.utc_offset_seconds === 'number' ? om.utc_offset_seconds : 19800 // IST fallback
  const observedAtMs = station?.observedAt
    ? Date.parse(station.observedAt)
    : typeof cur.time === 'string'
      ? Date.parse(`${cur.time.slice(0, 16)}Z`) - offsetSec * 1000
      : NaN
  const dataAgeMinutes = Number.isFinite(observedAtMs) ? Math.max(0, Math.round((Date.now() - observedAtMs) / 60_000)) : null
  const dataStatus: 'ok' | 'partial' | 'stale' | 'no-data' =
    aqi == null
      ? 'no-data'
      : (availablePollutants.length < pollutantKeys.length
          ? 'partial'
          : dataAgeMinutes != null && dataAgeMinutes > STALE_DATA_MINUTES
            ? 'stale'
            : 'ok')

  // hourly series: past 7 days + next 5 days
  const nowIso = typeof cur.time === 'string' ? cur.time : times[times.length - 1]
  let nowIdx = times.findIndex((t) => t.slice(0, 13) === nowIso.slice(0, 13))
  if (nowIdx < 0) nowIdx = times.length - 1
  const from = 0
  const to = times.length - 1

  const hourly: HourlyRow[] = []
  for (let i = from; i <= to; i++) {
    const row: Record<string, number | null> = {}
    for (const field of Object.keys(FIELD_MAP)) row[field] = (hr[field]?.[i] ?? null) as number | null
    const readings = readHour(row)
    hourly.push({
      time: times[i],
      aqi: computeAqi(readings).aqi,
      pm25: row.pm2_5,
      pm10: row.pm10,
      no2: row.nitrogen_dioxide,
      o3: row.ozone,
      so2: row.sulphur_dioxide,
      co: row.carbon_monoxide != null ? row.carbon_monoxide / 1000 : null,
      nh3: row.ammonia,
    })
  }

  // best 3-hour outdoor window in the next 36 hours — hours with NO valid
  // readings (null AQI) are skipped entirely, never counted as clean air
  let bestWindow: { start: string; end: string; aqi: number } | null = null
  {
    const horizonEnd = Math.min(times.length - 4, nowIdx + 36)
    let bestMean = Infinity
    let bestStart = -1
    for (let i = nowIdx + 1; i <= horizonEnd; i++) {
      let sum = 0
      let valid = 0
      for (let k = 0; k < 3; k++) {
        const row: Record<string, number | null> = {}
        for (const field of Object.keys(FIELD_MAP)) row[field] = (hr[field]?.[i + k] ?? null) as number | null
        const v = computeAqi(readHour(row)).aqi
        if (v != null) { sum += v; valid++ }
      }
      if (valid === 0) continue // all three hours missing → not a candidate
      const mean = sum / valid
      if (mean < bestMean) { bestMean = mean; bestStart = i }
    }
    if (bestStart >= 0 && Number.isFinite(bestMean)) {
      bestWindow = {
        start: times[bestStart],
        end: times[Math.min(bestStart + 3, times.length - 1)],
        aqi: Math.round(bestMean),
      }
    }
  }

  // daily aggregates: past days fully covered by series + future forecast days
  // (hours without readings are excluded from the mean, not counted as 0)
  const dailyMap = new Map<string, { sum: number; n: number; max: number }>()
  for (let i = 0; i < times.length; i++) {
    const d = times[i].slice(0, 10)
    const row: Record<string, number | null> = {}
    for (const field of Object.keys(FIELD_MAP)) row[field] = (hr[field]?.[i] ?? null) as number | null
    const v = computeAqi(readHour(row)).aqi
    if (v == null) continue
    const acc = dailyMap.get(d) ?? { sum: 0, n: 0, max: 0 }
    acc.sum += v; acc.n += 1
    if (v > acc.max) acc.max = v
    dailyMap.set(d, acc)
  }
  const daily = Array.from(new Set(times.map((t) => t.slice(0, 10))))
    .map((d) => {
      const acc = dailyMap.get(d)
      const mean = acc && acc.n ? Math.round(acc.sum / acc.n) : null
      const cat = categoryForNullable(mean)
      return {
        date: d,
        label: d === times[nowIdx].slice(0, 10) ? 'Today' : dayLabel(d + 'T00:00'),
        aqi: mean,
        max: acc?.max ?? null,
        category: cat.label,
        hex: cat.hex,
        isPast: d < times[nowIdx].slice(0, 10),
      }
    })
    .sort((a, b) => (a.date < b.date ? -1 : 1))

  // weather snapshot
  const wc = w?.current ?? {}
  const wd = w?.daily ?? {}
  const weather = {
    temperature: typeof wc.temperature_2m === 'number' ? wc.temperature_2m : null,
    feelsLike: typeof wc.apparent_temperature === 'number' ? wc.apparent_temperature : null,
    humidity: typeof wc.relative_humidity_2m === 'number' ? wc.relative_humidity_2m : null,
    windSpeed: typeof wc.wind_speed_10m === 'number' ? wc.wind_speed_10m : null,
    windDirection: typeof wc.wind_direction_10m === 'number' ? wc.wind_direction_10m : null,
    precipitation: typeof wc.precipitation === 'number' ? wc.precipitation : null,
    weatherCode: typeof wc.weather_code === 'number' ? wc.weather_code : null,
    sunrise: Array.isArray(wd.sunrise) ? (wd.sunrise[0] ?? null) : null,
    sunset: Array.isArray(wd.sunset) ? (wd.sunset[0] ?? null) : null,
  }

  const trend = trendOf(hourly, nowIso)

  const placeName = namedCustom || rg?.name || city.name
  const placeRegion = namedCustom
    ? (namedRegion ?? city.region)
    : (rg?.region || (km != null && km > 15 ? `near ${city.name}` : city.region))

  const source = station
    ? {
        kind: 'station' as const,
        label: `CPCB monitor · ${station.stationName}`,
        detail: station.attribution,
        observedAt: station.observedAt,
        scale: 'CPCB National AQI (0–500)',
        hourlySource: 'CAMS model (Open-Meteo)',
        beyondIndex,
        crossCheck: CROSS_CHECK_STATION,
      }
    : {
        kind: 'model' as const,
        label: 'CAMS model estimate (Open-Meteo)',
        detail: 'Satellite-assimilated estimate for this exact point',
        observedAt: null,
        scale: 'CPCB National AQI (0–500)',
        hourlySource: 'CAMS model (Open-Meteo)',
        beyondIndex,
        crossCheck: CROSS_CHECK_MODEL,
      }

  const payload = {
    city: {
      id: city.id,
      name: placeName,
      region: placeRegion,
      lat,
      lon,
      isCustom: customName != null || km != null,
      nearestKm: km,
    },
    updatedAt: new Date().toISOString(),
    localTime: nowIso,
    aqi,
    dataStatus,
    availablePollutants,
    missingPollutants,
    dataAgeMinutes,
    category: { label: category.label, hex: category.hex, glow: category.glow, summary: category.summary },
    dominant: dominant ? { key: dominant, name: POLLUTANT_META[dominant].name, full: POLLUTANT_META[dominant].full } : null,
    pollutants,
    weather,
    hourly,
    nowIndex: nowIdx - from,
    bestWindow: bestWindow
      ? { ...bestWindow, pretty: `${hhmm(bestWindow.start)}–${hhmm(bestWindow.end)}, ${dayLabel(bestWindow.start)}` }
      : null,
    daily,
    trend,
    source,
    aqiBasis: {
      standard: 'CPCB NAQI',
      windows: { '24h': ['pm25', 'pm10', 'no2', 'so2', 'nh3'], '8h': ['co', 'o3'] },
      sufficient: win.sufficient,
      coverage: win.coverage,
      stationInRange: Boolean(station),
    },
  }

  cacheSet(cacheKey, payload)
  return payload
}

// ------------------------------------------------------------------ /compare

export async function buildCompare(idsParam: string | null): Promise<CompareRow[]> {
  const cities = idsParam
    ? idsParam.split(',').map((id) => findCity(id)).filter((c): c is CityDef => c != null)
    : CITIES
  if (!cities.length) throw new Error('No valid city ids')

  const cacheKey = `cmp:${cities.map((c) => c.id).join(',')}`
  const cached = cacheGet<CompareRow[]>(cacheKey, TTL_COMPARE)
  if (cached) return cached

  const lats = cities.map((c) => c.lat).join(',')
  const lons = cities.map((c) => c.lon).join(',')
  const params = new URLSearchParams({
    latitude: lats,
    longitude: lons,
    current: 'pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,ammonia',
    timezone: 'auto',
  })
  const json = await fetchJsonWithRetry<OpenMeteoAirResponse | OpenMeteoAirResponse[]>(
    `https://air-quality-api.open-meteo.com/v1/air-quality?${params}`,
    15000,
    'Open-Meteo',
  )
  const list: OpenMeteoAirResponse[] = Array.isArray(json) ? json : [json]

  // official CPCB ground values per feed city — city-scoped feed pulls, each
  // cached 15 min (paged, dual-auth, stale-serve) so compare + dashboard
  // share the same snapshot without hammering the gateway
  const feedCities = [...new Set(cities.map((c) => feedCityName(c.id, c.name)))]
  const feedPairs = await Promise.all(
    feedCities.map(async (fc) => [fc, await getCityFeed(fc).catch(() => null)] as const),
  )
  const feedByCity = new Map(feedPairs)

  const rows: CompareRow[] = cities.map((city, i) => {
    const cur = list[i]?.current ?? {}
    const readings: Partial<Record<PollutantKey, number>> = {}
    for (const [field, key] of Object.entries(FIELD_MAP)) {
      const v = cur[field]
      if (typeof v === 'number' && Number.isFinite(v)) readings[key] = normalize(key, v)
    }
    const { aqi: modelAqi, dominant: modelDominant } = computeAqi(readings)

    let official: OfficialAqi | null = null
    const feedCity = feedCityName(city.id, city.name)
    const feed = feedByCity.get(feedCity)
    if (feed) {
      const cityRows = feed.records.filter((r) => r.city.toLowerCase() === feedCity.toLowerCase())
      if (cityRows.length) official = cityAverageAqi(cityRows, feedCity, cityRows[0].state)
    }

    const aqi = official ? official.aqi : modelAqi
    const cat = categoryForNullable(aqi)
    const byPollutant = new Map(official?.pollutants.map((p) => [p.key, p.avg]) ?? [])
    // observation instant: the official feed's timestamp when a monitor value
    // exists, otherwise the model hour — the UI shows it instead of implying
    // everything is "live right now"
    const modelTime = list[i]?.current?.time
    return {
      id: city.id,
      name: city.name,
      region: city.region,
      lat: city.lat,
      lon: city.lon,
      aqi,
      category: { label: cat.label, hex: cat.hex },
      dominant: official ? official.dominant : (modelDominant ? POLLUTANT_META[modelDominant].name : null),
      pm25: byPollutant.get('pm25') ?? (readings.pm25 ?? null),
      pm10: byPollutant.get('pm10') ?? (readings.pm10 ?? null),
      aqiSource: official ? 'cpcb-ground' : 'model',
      modelAqi,
      observedAt: official?.updatedAt ?? (typeof modelTime === 'string' ? modelTime : null),
    }
  })

  cacheSet(cacheKey, rows)
  return rows
}

// ------------------------------------------------------------------ /geocode

async function searchGeocode(query: string): Promise<GeoResult[]> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({
    name: query, count: '12', language: 'en', format: 'json',
  })}`
  const json = await fetchJsonWithRetry<{ results?: Array<Record<string, unknown>> }>(
    url,
    8000,
    'Geocoding',
  )
  const raw = json.results ?? []
  return raw.map((r) => ({
    id: `${r.latitude},${r.longitude}`,
    name: String(r.name ?? 'Unknown'),
    region: String(r.admin1 ?? ''),
    country: String(r.country ?? ''),
    lat: Number(r.latitude),
    lon: Number(r.longitude),
    population: Number(r.population ?? 0),
    kind: String(r.feature_code ?? ''),
  }))
}

/**
 * Locality-level forward search on OSM Nominatim — resolves neighbourhood
 * queries ("Raj Nagar, Ghaziabad") that a city-only geocoder fuzzy-matches to
 * the wrong city ("Rajkot"). Same free, key-less source already used for
 * reverse geocoding; cached per query for 24 h to respect the 1 req/s policy.
 */
async function nominatimSearch(query: string): Promise<GeoResult[]> {
  const url = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({
    q: query, format: 'jsonv2', limit: '5', addressdetails: '1', 'accept-language': 'en', countrycodes: 'in',
  })}`
  const res = await fetch(url, {
    headers: { 'User-Agent': 'AeroGuard-AI/3.9 (air-quality dashboard)', 'Accept-Language': 'en' },
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new Error(`Nominatim search error ${res.status}`)
  const raw = (await res.json()) as Array<Record<string, unknown>>
  return raw.map((r) => {
    const a = (r.address ?? {}) as Record<string, string>
    const name = a.neighbourhood || a.suburb || a.quarter || a.city_district ||
      a.village || a.town || a.hamlet || a.county || a.city || String(r.name ?? 'Unknown')
    return {
      id: `${r.lat},${r.lon}`,
      name,
      region: a.state || a.state_district || '',
      country: a.country ?? 'India',
      lat: Number(r.lat),
      lon: Number(r.lon),
      population: 0,
      kind: String(r.type ?? ''),
    }
  })
}

export async function buildGeocode(q: string): Promise<{ results: GeoResult[] }> {
  const query = q.trim().slice(0, 80)
  if (!query) return { results: [] as GeoResult[] }

  const cacheKey = `geo:${query.toLowerCase()}`
  const cached = cacheGet<GeoResult[]>(cacheKey, TTL_GEO)
  if (cached) return { results: cached }

  // relevance = how many query tokens actually appear in name+region; a
  // "Raj Nagar, Ghaziabad" match on "Rajkot" only shares the "raj" prefix
  const tokens = query.toLowerCase().split(/[\s,]+/).filter(Boolean)
  const relevance = (r: GeoResult): number => {
    const hay = `${r.name} ${r.region}`.toLowerCase()
    return tokens.filter((t) => hay.includes(t)).length
  }

  let results: GeoResult[] = []
  try {
    results = await searchGeocode(query)
  } catch { /* fall through to the OSM fallback */ }

  // multi-token queries must match at least two tokens, otherwise they are
  // fuzzy guesses — try the locality-level OSM search instead
  const minRelevant = tokens.length === 1 ? 1 : Math.min(tokens.length, 2)
  const strong = results.filter((r) => relevance(r) >= minRelevant)
  if (strong.length) {
    results = strong
  } else {
    try {
      const osm = await nominatimSearch(query)
      if (osm.length) results = osm
    } catch { /* keep whatever the city geocoder returned */ }
  }

  // rank: relevance first, then India, exactness, population
  results.sort((a, b) => {
    const rel = relevance(b) - relevance(a)
    if (rel) return rel
    const inA = a.country === 'India' ? 1 : 0
    const inB = b.country === 'India' ? 1 : 0
    if (inA !== inB) return inB - inA
    const exactA = a.name.toLowerCase() === query.toLowerCase() ? 1 : 0
    const exactB = b.name.toLowerCase() === query.toLowerCase() ? 1 : 0
    if (exactA !== exactB) return exactB - exactA
    return b.population - a.population
  })
  results = results.slice(0, 8)

  cacheSet(cacheKey, results)
  return { results }
}
