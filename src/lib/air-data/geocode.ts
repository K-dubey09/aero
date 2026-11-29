/**
 * @module air-data/geocode
 * Place-name resolution — locality-level, not city-level. Forward search
 * (Open-Meteo city geocoder, with an OSM Nominatim fallback for
 * neighbourhood queries like "Raj Nagar, Ghaziabad") and reverse geocoding
 * (GPS point → locality name). Both are cached 24 h with in-flight
 * de-duplication to respect Nominatim's 1 req/s usage policy. Fail-soft:
 * callers fall back to the nearest monitored city.
 */
import { cacheGet, cacheSet, cacheHas, TTL_GEO, TTL_REVERSE_GEO } from './cache'
import { fetchJsonWithRetry } from './http'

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

// ------------------------------------------------------------------ reverse geocoding (hyperlocal naming)

interface ReverseGeo { name: string; region: string }

const REVERSE_INFLIGHT = new Map<string, Promise<ReverseGeo | null>>()

/**
 * Names an arbitrary GPS coordinate precisely — "Vaishali, Uttar Pradesh"
 * instead of "near Delhi". Uses OSM Nominatim server-side (free, no key),
 * cached per ~1 km cell for 24 h with in-flight de-duplication to respect
 * the 1 req/s usage policy. Fail-soft: null → caller falls back to the
 * nearest monitored city.
 */
export async function reverseGeocode(lat: number, lon: number): Promise<ReverseGeo | null> {
  const key = `rg:${lat.toFixed(2)},${lon.toFixed(2)}`
  const cached = cacheGet<ReverseGeo | null>(key, TTL_REVERSE_GEO)
  if (cached !== null || cacheHas(key)) return cached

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

// ------------------------------------------------------------------ forward geocoding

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
