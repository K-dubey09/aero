/**
 * @module air-data/compare
 * The 67-city network snapshot behind /api/compare: one bulk CAMS model pull
 * for every city plus per-city official CPCB feed lookups (city-scoped,
 * cached 15 min). A city's row shows the official ground value when a
 * monitor value exists (`aqiSource: 'cpcb-ground'`), otherwise the model
 * estimate — and every row carries its own observation instant.
 */
import {
  CITIES, findCity, computeAqi, categoryForNullable, POLLUTANT_META,
  type PollutantKey, type CityDef,
} from '../aqi'
import { getCityFeed } from '../cpcb-server'
import { cityAverageAqi, feedCityName, type OfficialAqi } from '../cpcb'
import { fetchJsonWithRetry, normalize, FIELD_MAP, type OpenMeteoAirResponse } from './http'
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
