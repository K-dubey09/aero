/**
 * @module air-data/compare
 * The 67-city network snapshot behind /api/compare: one bulk CAMS pull for
 * every city plus per-city official CPCB feed lookups (city-scoped, cached
 * 15 min). A city's row shows the official ground value when a monitor value
 * exists (`aqiSource: 'cpcb-ground'`), otherwise the model estimate — and
 * every row carries its own observation instant.
 *
 * CONSISTENCY CONTRACT (v4.10): model rows are computed with EXACTLY the same
 * CPCB methodology as the dashboard snapshot (src/lib/air-data/snapshot.ts) —
 * the official averaging windows (24 h for PM2.5/PM10/NO2/SO2/NH3, 8 h for
 * CO/O3, minimum-data rules) applied to the hourly series, instantaneous
 * values only as the fallback basis. Before v4.10 the compare grid used raw
 * `current` concentrations while the dashboard used windowed averages, so the
 * same coordinate could read 325 on the dashboard and 371 on compare — the
 * cross-surface divergence class the data plane exists to eliminate.
 */
import {
  CITIES, findCity, computeAqi, categoryForNullable, POLLUTANT_META,
  cpcbWindowed, CPCB_MIN_24H, CPCB_MIN_8H,
  type PollutantKey, type CityDef, type SeriesPoint,
} from '../aqi'
import { getCityFeed } from '../cpcb-server'
import { cityAverageAqi, feedCityName, type OfficialAqi } from '../cpcb'
import { fetchJsonWithRetry, normalize, readHour, FIELD_MAP, type OpenMeteoAirResponse } from './http'
import { cacheGet, cacheSet, TTL_COMPARE } from './cache'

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
  const pollutantFields = 'pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,ammonia'
  const params = new URLSearchParams({
    latitude: lats,
    longitude: lons,
    current: pollutantFields,
    // the trailing 24 h of hourly data — enough for the official CPCB
    // averaging windows ending at the current hour (identical basis to the
    // dashboard snapshot; a full 7-day series per city would be waste here)
    hourly: pollutantFields,
    past_days: '2',
    forecast_days: '1',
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
    const om = list[i] ?? {}
    const cur = om.current ?? {}
    const hr = om.hourly ?? { time: [] }
    const times: string[] = hr.time ?? []

    // instantaneous readings — the dashboard's fallback basis, same convention
    const curReadings: Partial<Record<PollutantKey, number>> = {}
    for (const [field, key] of Object.entries(FIELD_MAP)) {
      const v = cur[field]
      if (typeof v === 'number' && Number.isFinite(v)) curReadings[key] = normalize(key, v)
    }

    // -------- the SAME CPCB-windowed model basis the dashboard computes:
    // 24 h averages for PM2.5/PM10/NO2/SO2/NH3, 8 h for CO/O3, applied only
    // when the window has enough real hours (minimum-data rules). Without
    // this the grid read raw `current` while the dashboard read windowed
    // averages — two different numbers for the same air.
    const modelBasis: Partial<Record<PollutantKey, number>> = { ...curReadings }
    if (times.length) {
      const curTime = typeof cur.time === 'string' ? cur.time : times[times.length - 1]
      const nowIdxPre = times.findIndex((t) => t.slice(0, 13) === curTime.slice(0, 13))
      const winIdx = nowIdxPre >= 0 ? nowIdxPre : times.length - 1
      const series: SeriesPoint[] = times.map((t, k) => {
        const row: Record<string, number | null> = {}
        for (const field of Object.keys(FIELD_MAP)) row[field] = (hr[field]?.[k] ?? null) as number | null
        return { time: t, readings: readHour(row) }
      })
      const win = cpcbWindowed(series, winIdx)
      for (const key of Object.keys(win.readings) as PollutantKey[]) {
        const min = key === 'co' || key === 'o3' ? CPCB_MIN_8H : CPCB_MIN_24H
        if ((win.coverage[key] ?? 0) >= min && win.readings[key] != null) {
          modelBasis[key] = win.readings[key] as number
        }
      }
    }
    const { aqi: modelAqi, dominant: modelDominant } = computeAqi(modelBasis)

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
    const modelTime = typeof cur.time === 'string' ? cur.time : null
    return {
      id: city.id,
      name: city.name,
      region: city.region,
      lat: city.lat,
      lon: city.lon,
      aqi,
      category: { label: cat.label, hex: cat.hex },
      dominant: official ? official.dominant : (modelDominant ? POLLUTANT_META[modelDominant].name : null),
      pm25: byPollutant.get('pm25') ?? (modelBasis.pm25 ?? null),
      pm10: byPollutant.get('pm10') ?? (modelBasis.pm10 ?? null),
      aqiSource: official ? 'cpcb-ground' : 'model',
      modelAqi,
      observedAt: official?.updatedAt ?? modelTime,
    }
  })

  cacheSet(cacheKey, rows)
  return rows
}
