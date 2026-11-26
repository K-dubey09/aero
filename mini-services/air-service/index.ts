/**
 * AeroGuard air-data mini service (bun runtime).
 *
 * The sandboxed Next.js server cannot reach external APIs, while bun can —
 * so this service owns every Open-Meteo call, computes CPCB AQI and caches
 * aggressively. Next.js API routes proxy to it on localhost:3031.
 *
 * Endpoints:
 *   /health
 *   /air-quality?city=<id> | ?lat=&lon=&name=&region=   — full dashboard payload
 *   /compare?ids=a,b,c                                  — batch snapshot of cities
 *   /geocode?q=<text>                                   — locality search (India-first)
 */
import {
  CITIES, findCity, computeAqi, categoryFor, nearestCity, POLLUTANT_META,
  type PollutantKey, type CityDef,
} from '../../src/lib/aqi'
import { createServer } from 'http'

const PORT = 3031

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

interface ReverseGeo { name: string; region: string }

/**
 * Hyperlocal naming for GPS points (same logic as src/lib/air-data-core.ts):
 * resolves coordinates to the actual locality via OSM Nominatim, cached per
 * ~1 km cell for 24 h. Fail-soft → caller falls back to the nearest city.
 */
async function reverseGeocode(lat: number, lon: number): Promise<ReverseGeo | null> {
  const key = `rg:${lat.toFixed(2)},${lon.toFixed(2)}`
  const cached = cacheGet<ReverseGeo | null>(key, TTL_REVERSE_GEO)
  if (cached !== null || CACHE.has(key)) return cached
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
    const value = { name, region: a.state || a.state_district || '' }
    cacheSet(key, value)
    return value
  } catch {
    cacheSet(key, null) // don't hammer a dead upstream
    return null
  }
}

// ------------------------------------------------------------------ types

interface OpenMeteoAirResponse {
  current?: Record<string, number | string | null>
  hourly?: { time: string[] } & Record<string, (number | null)[] | undefined>
  error?: boolean
  reason?: string
}

interface OpenMeteoWeatherResponse {
  current?: Record<string, number | string | null>
  daily?: { time?: string[]; sunrise?: string[]; sunset?: string[] } & Record<string, unknown>
  error?: boolean
  reason?: string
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
  const res = await fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?${params}`, {
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error(`Open-Meteo air error ${res.status}`)
  return (await res.json()) as OpenMeteoAirResponse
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
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`, {
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error(`Open-Meteo weather error ${res.status}`)
  return (await res.json()) as OpenMeteoWeatherResponse
}

// ------------------------------------------------------------------ helpers

function dayLabel(isoLocal: string): string {
  const d = new Date(isoLocal + ':00')
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })
}

function hhmm(isoLocal: string): string {
  return isoLocal.slice(11, 16)
}

function trendOf(hourly: Array<{ time: string; aqi: number }>, nowIso: string) {
  const pastSlice = hourly.filter((h) => h.time <= nowIso).slice(-6)
  const futSlice = hourly.filter((h) => h.time > nowIso).slice(0, 6)
  if (!pastSlice.length || !futSlice.length) {
    return { direction: 'stable' as const, deltaPct: 0, pastMean: null, nextMean: null }
  }
  const p = pastSlice.reduce((s, h) => s + h.aqi, 0) / pastSlice.length
  const f = futSlice.reduce((s, h) => s + h.aqi, 0) / futSlice.length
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

function resolveLocation(cityId: string | null, latRaw: string | null, lonRaw: string | null): { lat: number; lon: number; city: CityDef; km: number | null } {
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

async function buildAirQuality(params: URLSearchParams) {
  const { lat, lon, city, km } = resolveLocation(
    params.get('city'),
    params.get('lat'),
    params.get('lon'),
  )
  const customName = params.get('name')
  const customRegion = params.get('region')
  // GPS picks send "My location" — resolve the real locality server-side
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
    // refresh the label so a renamed/custom location still reads correctly
    const data = JSON.parse(JSON.stringify(cached)) as {
      city?: { name?: string; region?: string }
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
  const { aqi, dominant, subIndices } = computeAqi(curReadings)
  const category = categoryFor(aqi)

  const pollutantKeys: PollutantKey[] = ['pm25', 'pm10', 'no2', 'so2', 'co', 'o3', 'nh3']
  const pollutants = pollutantKeys.map((key) => ({
    key,
    name: POLLUTANT_META[key].name,
    full: POLLUTANT_META[key].full,
    unit: POLLUTANT_META[key].unit,
    value: curReadings[key] ?? null,
    subIndex: subIndices[key] ?? null,
    who: POLLUTANT_META[key].who > 0 ? POLLUTANT_META[key].who : null,
  }))

  // hourly series: past 7 days + next 5 days
  const nowIso = typeof cur.time === 'string' ? cur.time : times[times.length - 1]
  let nowIdx = times.findIndex((t) => t.slice(0, 13) === nowIso.slice(0, 13))
  if (nowIdx < 0) nowIdx = times.length - 1
  const from = 0
  const to = times.length - 1

  const hourly: Array<{
    time: string; aqi: number; pm25: number | null; pm10: number | null
    no2: number | null; o3: number | null; so2: number | null; co: number | null; nh3: number | null
  }> = []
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

  // best 3-hour outdoor window in the next 36 hours
  let bestWindow: { start: string; end: string; aqi: number } | null = null
  {
    const horizonEnd = Math.min(times.length - 4, nowIdx + 36)
    let bestMean = Infinity
    let bestStart = -1
    for (let i = nowIdx + 1; i <= horizonEnd; i++) {
      let sum = 0
      for (let k = 0; k < 3; k++) {
        const row: Record<string, number | null> = {}
        for (const field of Object.keys(FIELD_MAP)) row[field] = (hr[field]?.[i + k] ?? null) as number | null
        sum += computeAqi(readHour(row)).aqi
      }
      const mean = sum / 3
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
  const dailyMap = new Map<string, { sum: number; n: number; max: number }>()
  for (let i = 0; i < times.length; i++) {
    const d = times[i].slice(0, 10)
    const row: Record<string, number | null> = {}
    for (const field of Object.keys(FIELD_MAP)) row[field] = (hr[field]?.[i] ?? null) as number | null
    const v = computeAqi(readHour(row)).aqi
    const acc = dailyMap.get(d) ?? { sum: 0, n: 0, max: 0 }
    acc.sum += v; acc.n += 1
    if (v > acc.max) acc.max = v
    dailyMap.set(d, acc)
  }
  const daily = Array.from(dailyMap.entries())
    .map(([d, acc]) => {
      const mean = Math.round(acc.sum / acc.n)
      return {
        date: d,
        label: d === times[nowIdx].slice(0, 10) ? 'Today' : dayLabel(d + 'T00:00'),
        aqi: mean,
        max: acc.max,
        category: categoryFor(mean).label,
        hex: categoryFor(mean).hex,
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
  }

  cacheSet(cacheKey, payload)
  return payload
}

// ------------------------------------------------------------------ /compare

interface CompareRow {
  id: string; name: string; region: string; lat: number; lon: number
  aqi: number; category: { label: string; hex: string }
  dominant: string | null; pm25: number | null; pm10: number | null
}

async function buildCompare(idsParam: string | null) {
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
  const res = await fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?${params}`, {
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw new Error(`Open-Meteo error ${res.status}`)
  const json = await res.json()
  const list: OpenMeteoAirResponse[] = Array.isArray(json) ? json : [json]

  const rows: CompareRow[] = cities.map((city, i) => {
    const cur = list[i]?.current ?? {}
    const readings: Partial<Record<PollutantKey, number>> = {}
    for (const [field, key] of Object.entries(FIELD_MAP)) {
      const v = cur[field]
      if (typeof v === 'number' && Number.isFinite(v)) readings[key] = normalize(key, v)
    }
    const { aqi, dominant } = computeAqi(readings)
    const cat = categoryFor(aqi)
    return {
      id: city.id,
      name: city.name,
      region: city.region,
      lat: city.lat,
      lon: city.lon,
      aqi,
      category: { label: cat.label, hex: cat.hex },
      dominant: dominant ? POLLUTANT_META[dominant].name : null,
      pm25: readings.pm25 ?? null,
      pm10: readings.pm10 ?? null,
    }
  })

  cacheSet(cacheKey, rows)
  return rows
}

// ------------------------------------------------------------------ /geocode

interface GeoResult {
  id: string
  name: string
  region: string
  country: string
  lat: number
  lon: number
  population: number
  kind: string
}

async function searchGeocode(query: string): Promise<GeoResult[]> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({
    name: query, count: '12', language: 'en', format: 'json',
  })}`
  const res = await fetch(url, { signal: AbortSignal.timeout(12000) })
  if (!res.ok) throw new Error(`Geocoding error ${res.status}`)
  const json: { results?: Array<Record<string, unknown>> } = await res.json()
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

async function buildGeocode(q: string) {
  const query = q.trim().slice(0, 80)
  if (!query) return { results: [] as GeoResult[] }

  const cacheKey = `geo:${query.toLowerCase()}`
  const cached = cacheGet<GeoResult[]>(cacheKey, TTL_GEO)
  if (cached) return { results: cached }

  let results = await searchGeocode(query)
  if (!results.length && query.includes(' ')) {
    results = await searchGeocode(query.split(/\s+/)[0])
  }

  // India-first ranking: IN results above others, then population, then exactness
  results.sort((a, b) => {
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

// ------------------------------------------------------------------ server

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`)
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Access-Control-Allow-Origin', '*')

  try {
    if (url.pathname === '/health') {
      res.end(JSON.stringify({ ok: true, ts: Date.now() }))
      return
    }
    if (url.pathname === '/air-quality') {
      const data = await buildAirQuality(url.searchParams)
      res.end(JSON.stringify(data))
      return
    }
    if (url.pathname === '/compare') {
      const data = await buildCompare(url.searchParams.get('ids'))
      res.end(JSON.stringify({ cities: data }))
      return
    }
    if (url.pathname === '/geocode') {
      const data = await buildGeocode(url.searchParams.get('q') ?? '')
      res.end(JSON.stringify(data))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'Not found' }))
  } catch (e) {
    console.error('[air-service] error:', e instanceof Error ? e.message : e)
    res.statusCode = 502
    res.end(JSON.stringify({ error: 'Could not reach the air-data service upstream. Please retry in a moment.' }))
  }
})

server.listen(PORT, () => {
  console.log(`[air-service] running on port ${PORT}`)
})
