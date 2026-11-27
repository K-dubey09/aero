/**
 * Server-side CPCB CAAQMS integration — feed transport, caching, monitor
 * geocoding (data.gov.in official feed, keyless by default).
 *
 * This is the PRIMARY ground-truth source for station-first AQI: it works
 * with no configuration at all (data.gov.in's documented public sample key,
 * rate-limited but fine because the whole feed is cached 15 minutes across
 * the deployment), so real monitor values appear out of the box. When a
 * WAQI token happens to be configured, air-station.ts uses it as a fallback
 * for points the data.gov.in feed does not cover.
 *
 * Persistence rides the backend DataCache table (L2, shared across serverless
 * instances) via simple {v, at} envelopes; L1 is process memory.
 */

import {
  CPCB_RESOURCE_ID, CPCB_TTL_MS, cpcbFeedBase, dataGovKey,
  parseCpcbFeed, officialAqiFromRecords, cityAverageAqi, feedCityName,
  pickNearestStation, prettyStationLabel,
  type CpcbFeed, type OfficialAqi, type StationCoords,
} from './cpcb'
import { db, ensureSchema } from './db'
import { nearestCity } from './aqi'

// ------------------------------------------------------------------ envelope helpers (DataCache L2)

interface Envelope<T> { v: T; at: number }

async function cacheGet<T>(key: string): Promise<Envelope<T> | null> {
  try {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key } })
    if (!row) return null
    const at = Date.parse(row.updatedAt)
    return { v: JSON.parse(row.payload) as T, at: Number.isFinite(at) ? at : 0 }
  } catch {
    return null
  }
}

async function cachePut<T>(key: string, v: T): Promise<void> {
  try {
    await ensureSchema()
    const payload = JSON.stringify(v)
    const updatedAt = new Date().toISOString()
    await db.dataCache.upsert({
      where: { key },
      create: { key, payload, updatedAt },
      update: { payload, updatedAt },
    })
  } catch { /* L2 best-effort — L1 still serves this instance */ }
}

// ------------------------------------------------------------------ feed transport

const FEED_KEY = 'cpcb:feed:v1'
const GEO_TTL_MS = 30 * 24 * 60 * 60 * 1000 // resolved monitor coords ≈ permanent
const GEO_FAIL_TTL_MS = 24 * 60 * 60 * 1000 // retry broken lookups once a day
const GEO_PER_REQUEST_BUDGET = 3 // Nominatim policy — stay small per request

let memFeed: { feed: CpcbFeed; ts: number } | null = null
let memFeedInflight: Promise<CpcbFeed | null> | null = null
const geoInflight = new Map<string, Promise<{ lat: number; lon: number } | null>>()

async function fetchJson<T>(url: string, timeoutMs: number, label: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
  if (!res.ok) throw new Error(`${label} error ${res.status}`)
  return (await res.json()) as T
}

function feedUrl(limit: number): string {
  const params = new URLSearchParams({
    'api-key': dataGovKey(),
    limit: String(limit),
    format: 'json',
  })
  return `${cpcbFeedBase()}/resource/${CPCB_RESOURCE_ID}?${params}`
}

async function fetchFeed(): Promise<CpcbFeed | null> {
  const json = await fetchJson<unknown>(feedUrl(10000), 9000, 'CPCB feed')
  const feed = parseCpcbFeed(json)
  if (!feed.records.length) return null
  memFeed = { feed, ts: Date.now() }
  await cachePut(FEED_KEY, { feed }) // siblings reuse it until it goes stale
  return feed
}

/**
 * Full CPCB feed, honoring the 15-minute window across memory + DataCache.
 * Never throws — a dead feed just means "no official value, use the model".
 */
export async function getCpcbFeed(): Promise<CpcbFeed | null> {
  if (memFeed && Date.now() - memFeed.ts < CPCB_TTL_MS) return memFeed.feed

  if (!memFeedInflight) {
    memFeedInflight = (async (): Promise<CpcbFeed | null> => {
      const env = await cacheGet<{ feed: CpcbFeed }>(FEED_KEY)
      if (env && Date.now() - env.at < CPCB_TTL_MS) {
        memFeed = { feed: env.v.feed, ts: env.at }
        return env.v.feed
      }
      try {
        return await fetchFeed()
      } catch {
        return null
      }
    })()
    try {
      return await memFeedInflight
    } finally {
      memFeedInflight = null
    }
  }
  return memFeedInflight
}

let probeCache: { ok: boolean; latencyMs: number; records: number | null; at: number } | null = null

/** Cheap reachability probe for /health — 1 record, short timeout, cached 5 min. */
export async function probeCpcbFeed(): Promise<{ ok: boolean; latencyMs: number; records: number | null }> {
  if (probeCache && Date.now() - probeCache.at < 5 * 60_000) {
    return { ok: probeCache.ok, latencyMs: probeCache.latencyMs, records: probeCache.records }
  }
  const t0 = Date.now()
  try {
    const json = await fetchJson<{ records?: unknown[] }>(feedUrl(1), 5000, 'CPCB probe')
    const out = { ok: true, latencyMs: Date.now() - t0, records: Array.isArray(json.records) ? json.records.length : null }
    probeCache = { ...out, at: Date.now() }
    return out
  } catch {
    const out = { ok: false, latencyMs: Date.now() - t0, records: null }
    probeCache = { ...out, at: Date.now() }
    return out
  }
}

// ------------------------------------------------------------------ monitor geocoding (persisted)

function geoSleep(ms: number) { return new Promise((r) => setTimeout(r, ms)) }

async function nominatimStation(query: string): Promise<{ lat: number; lon: number } | null> {
  const url = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({
    q: query, format: 'jsonv2', limit: '3', countrycodes: 'in', 'accept-language': 'en',
  })}`
  try {
    await geoSleep(1100) // be a polite OSM citizen
    const res = await fetch(url, {
      headers: { 'User-Agent': 'AeroGuard-AI/3.6 (air-quality dashboard)' },
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return null
    const list = (await res.json()) as Array<{ lat?: string; lon?: string }>
    const hit = list.find((x) => x.lat && x.lon) ?? null
    if (!hit) return null
    const lat = Number(hit.lat)
    const lon = Number(hit.lon)
    return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null
  } catch {
    return null
  }
}

/** Monitors sit at landmark localities — bias the geocoder with the city + India. */
function stationQuery(station: string, city: string): string {
  const head = station.split(/\s+-\s+/)[0]?.trim() || station
  return `${head}, ${city}, India`
}

function geoKey(label: string): string {
  // label can be long; keep DataCache keys short and stable
  let h = 0
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) | 0
  return `cpcb:geo:${(h >>> 0).toString(36)}`
}

/**
 * Coordinates for a station label — DataCache-persisted, geocoded on miss.
 * Failures are cached too (shorter TTL) so a broken lookup can't hammer OSM.
 */
async function stationCoords(station: string, city: string): Promise<{ lat: number; lon: number } | null> {
  const key = geoKey(station)
  const env = await cacheGet<{ lat: number | null; lon: number | null }>(key)
  if (env) {
    const age = Date.now() - env.at
    if (env.v.lat != null && env.v.lon != null) return { lat: env.v.lat, lon: env.v.lon }
    if (age < GEO_FAIL_TTL_MS) return null // known-bad, retry later
  }

  let job = geoInflight.get(key)
  if (!job) {
    job = (async () => {
      const pos = await nominatimStation(stationQuery(station, city))
      await cachePut(key, pos ?? { lat: null, lon: null })
      return pos
    })()
    geoInflight.set(key, job)
    job.finally(() => geoInflight.delete(key)).catch(() => {})
  }
  return job
}

// ------------------------------------------------------------------ public builder

/**
 * Official CPCB value for a coordinate:
 *  1. monitor nearest to the coords within 25 km (precision pin), or
 *  2. official city average across every monitor of the feed city, or
 *  3. null → caller keeps the model estimate / tries WAQI.
 */
export async function officialForCoords(lat: number, lon: number): Promise<OfficialAqi | null> {
  const feed = await getCpcbFeed()
  if (!feed) return null
  const near = nearestCity(lat, lon)
  const feedCity = feedCityName(near.city.id, near.city.name)

  const cityRows = feed.records.filter((r) => r.city.toLowerCase() === feedCity.toLowerCase())
  if (!cityRows.length) return null

  const stations = [...new Set(cityRows.map((r) => r.station))]

  // resolve coords for the first few monitors (budgeted per request), then pin
  const resolved: StationCoords[] = []
  let budget = GEO_PER_REQUEST_BUDGET
  for (const label of stations) {
    const pos = await stationCoords(label, feedCity)
    if (pos) resolved.push({ label, lat: pos.lat, lon: pos.lon })
    else budget -= 1
    if (budget <= 0) break
  }

  const nearest = pickNearestStation(resolved, lat, lon, 25)
  if (nearest) {
    const rows = cityRows.filter((r) => r.station === nearest.label)
    const official = officialAqiFromRecords(rows, {
      station: prettyStationLabel(nearest.label, feedCity),
      stationKm: Math.round(nearest.km * 10) / 10,
      city: feedCity,
      state: rows[0].state,
    })
    if (official) return official
  }

  return cityAverageAqi(cityRows, feedCity, cityRows[0].state)
}
