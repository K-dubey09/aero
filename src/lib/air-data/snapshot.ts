/**
 * @module air-data/snapshot
 * The one place-snapshot builder behind /api/air-quality (and therefore the
 * dashboard, compare's "you" block, AERO chat and Telegram). Station-first:
 * a CPCB monitor in range contributes real ground readings to the headline;
 * otherwise the CAMS model path applies the official CPCB averaging windows
 * (24 h / 8 h with minimum-data rules). Every payload carries its observation
 * instant, data-completeness status and honest source labels.
 */
import {
  CITIES, findCity, computeAqi, categoryForNullable, nearestCity, POLLUTANT_META,
  cpcbWindowed, CPCB_MIN_24H, CPCB_MIN_8H,
  type PollutantKey, type CityDef, type SeriesPoint,
} from '../aqi'
import { fetchNearestStation, beyondCpcbIndex } from '../air-station'
import { fetchAir, fetchWeather, FIELD_MAP, normalize, readHour } from './http'
import { cacheGet, cacheSet, TTL_AQ } from './cache'
import { reverseGeocode } from './geocode'

/** A reading older than this is labelled stale in the UI and AERO's answers
 *  (audit requirement: staleness must be visible, never silent). */
export const STALE_DATA_MINUTES = 90

export interface HourlyRow {
  /** null = that hour had no valid readings — a gap in the chart, never zero */
  time: string; aqi: number | null; pm25: number | null; pm10: number | null
  no2: number | null; o3: number | null; so2: number | null; co: number | null; nh3: number | null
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
