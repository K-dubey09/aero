/**
 * Server-side CPCB CAAQMS integration — feed transport, caching, monitor
 * geocoding (data.gov.in official feed, keyless by default).
 *
 * This is the SINGLE ground-truth source for station-first AQI: it works
 * with no configuration at all (data.gov.in's documented public sample key,
 * rate-limited but fine because the whole feed is cached 15 minutes across
 * the deployment), so real monitor values appear out of the box. Where the
 * feed does not cover a point, air-station.ts returns null and the callers
 * fall back to the CPCB-indexed CAMS model estimate.
 *
 * Persistence rides the backend DataCache table (L2, shared across serverless
 * instances) via simple {v, at} envelopes; L1 is process memory.
 */

import {
  CPCB_RESOURCE_ID, CPCB_TTL_MS, cpcbFeedBase, dataGovKey,
  parseCpcbFeed, accumulatePageRecords, officialAqiFromRecords, cityAverageAqi, feedCityName,
  pickNearestStation, prettyStationLabel,
  type CpcbFeed, type CpcbRecord, type OfficialAqi, type StationCoords,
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

/**
 * data.gov.in transport, production-hardened.
 *
 * Three facts about this gateway that the naive client gets wrong:
 *
 *  1. AUTH: the classic `?api-key=...` query param stopped working for some
 *     resources after the 2025 console migration ("Authorization field
 *     missing"), while the header form is rejected by the legacy path. We
 *     send BOTH styles on every call, so either generation accepts us.
 *  2. PAGE CAP: `limit` is capped per request — the documented public sample
 *     key returns at most ~10 records even when asked for 10000. A single
 *     unfiltered request therefore yields an arbitrary slice of the ~10k-row
 *     feed and almost never contains the city we need. Fix: query the feed
 *     FILTERED BY CITY and walk `offset` pages until the reported `total`
 *     is covered. A city like Ghaziabad (~8 monitors × 7 pollutants ≈ 56
 *     rows) needs ~6 sample-key pages — cheap and fully cached.
 *  3. STALENESS: the gateway itself is occasionally unreachable (Cloudflare
 *     522). The last-good per-city snapshot is kept in DataCache and served
 *     stale for up to 6 h rather than dropping the user to the model grid.
 */

const FEED_STALE_OK_MS = 6 * 60 * 60 * 1000
/**
 * NEGATIVE-CACHE window for a failed gateway attempt (v4.11). When data.gov.in
 * is down/blocked from the host, EVERY cold city feed used to pay the full
 * multi-page timeout chain before falling back to the model path — that was
 * the dominant cold-fetch latency when the probe shows "unreachable". After
 * one failure the gateway is given up on for this window (memory + DataCache),
 * and cold fetches fall straight through to the labelled model estimate.
 */
const FEED_NEG_TTL_MS = 10 * 60 * 1000
const PAGE_SIZE = 100
const PAGE_MAX = 14
const PAGE_BUDGET_MS = 12_000
const PAGE_TIMEOUT_MS = 5_000
const GEO_FAIL_TTL_MS = 24 * 60 * 60 * 1000 // retry broken lookups once a day
const GEO_PER_REQUEST_BUDGET = 3 // Nominatim policy — stay small per request

const geoInflight = new Map<string, Promise<{ lat: number; lon: number } | null>>()

/** Identifying User-Agent for data.gov.in — bare runtime agents (undici) sometimes get 403'd. */
const CPCB_UA = 'AeroGuardAI/4.1 (+https://github.com/K-dubey09/aero; air-quality dashboard)'

async function fetchJson<T>(url: string, timeoutMs: number, label: string, headers?: Record<string, string>): Promise<T> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
    // NIC's gateway sometimes 403s requests without an identifying User-Agent —
    // send one that names the app instead of the runtime's bare "undici"
    headers: { Accept: 'application/json', 'User-Agent': CPCB_UA, ...headers },
  })
  if (!res.ok) throw new Error(`${label} error ${res.status}`)
  return (await res.json()) as T
}

interface FeedPageQuery {
  city?: string // filters[city] — the paged path is always city-scoped
  limit: number
  offset: number
  timeoutMs?: number
}

/** Auth style that last worked; probed in order, cached per warm instance. */
let authStyle: 'both' | 'query' | 'header' = 'both'

function feedUrl(q: FeedPageQuery): string {
  const params = new URLSearchParams({
    'api-key': dataGovKey(),
    limit: String(q.limit),
    format: 'json',
  })
  if (q.offset > 0) params.set('offset', String(q.offset))
  if (q.city) params.set('filters[city]', q.city)
  return `${cpcbFeedBase()}/resource/${CPCB_RESOURCE_ID}?${params}`
}

const AUTH_HEADERS: Record<string, Record<string, string>> = {
  both: { Authorization: `Bearer ${dataGovKey()}` },
  header: { Authorization: `Bearer ${dataGovKey()}` },
  query: {},
}

/** One gateway call under the current auth style; null when auth was rejected. */
async function fetchPageOnce(q: FeedPageQuery): Promise<CpcbFeed | null> {
  try {
    const json = await fetchJson<unknown>(feedUrl(q), q.timeoutMs ?? 8000, 'CPCB feed', AUTH_HEADERS[authStyle])
    // the gateway answers auth problems with HTTP 200 + an error body
    if (json && typeof json === 'object' && 'error' in (json as Record<string, unknown>)) return null
    return parseCpcbFeed(json)
  } catch {
    return null
  }
}

/** One page through every auth style until one returns parseable records.
 *  The per-call timeout is bounded (PAGE_TIMEOUT_MS) so a fully dead gateway
 *  cannot own the request path. */
async function fetchPage(q: FeedPageQuery): Promise<CpcbFeed | null> {
  const all: Array<'both' | 'query' | 'header'> = ['both', 'query', 'header']
  const order: Array<'both' | 'query' | 'header'> = [authStyle, ...all.filter((s) => s !== authStyle)]
  for (const style of order) {
    authStyle = style
    const feed = await fetchPageOnce({ ...q, timeoutMs: q.timeoutMs ?? PAGE_TIMEOUT_MS })
    if (feed && (feed.records.length > 0 || feed.total == null)) return feed
    if (feed && feed.records.length === 0 && feed.total === 0) return feed // genuinely empty (e.g. city filter matched nothing)
  }
  return null
}

/**
 * Walks `offset` pages for one query until the feed's own `total` is
 * covered (or the safety limits trip). The per-request page cap of the
 * sample key (10 rows) and the real cap (1000) are both handled: the loop
 * simply advances by however many rows actually came back.
 *
 * v4.11: when the FIRST page fails under every auth style the gateway itself
 * is down — walking further pages cannot help, so the walk stops immediately
 * instead of burning its full budget on doomed attempts.
 */
async function fetchPaged(q: Omit<FeedPageQuery, 'offset'>): Promise<CpcbFeed | null> {
  const pages: CpcbRecord[][] = []
  let total: number | null = null
  let offset = 0
  const deadline = Date.now() + PAGE_BUDGET_MS
  for (let p = 0; p < PAGE_MAX && Date.now() < deadline; p++) {
    const page = await fetchPage({ ...q, offset })
    if (!page) {
      if (p === 0) return null // gateway unreachable — no point walking pages
      return pages.length ? accumulatePageRecords(pages, total) : null
    }
    if (p === 0) total = page.total
    if (!page.records.length) break
    pages.push(page.records)
    offset += page.records.length
    if (total != null && offset >= total) break
  }
  return pages.length ? accumulatePageRecords(pages, total) : null
}

// ------------------------------------------------------------------ per-city feed cache (L1 + L2 + stale-serve)

interface CityCacheEntry { feed: CpcbFeed; ts: number }

const memCity = new Map<string, CityCacheEntry>()
const memCityInflight = new Map<string, Promise<CpcbFeed | null>>()
/** in-memory half of the negative cache: city → ms timestamp of the last failure */
const memCityNeg = new Map<string, number>()

function cityCacheKey(feedCity: string): string {
  return `cpcb:city:${feedCity.toLowerCase().replace(/[^a-z]+/g, '-')}:v2`
}

/** Separate key for the negative marker — the last-good feed snapshot must
 *  never be overwritten by a failure record. */
function cityNegKey(feedCity: string): string {
  return `${cityCacheKey(feedCity)}:neg`
}

async function fetchCityRecords(feedCity: string): Promise<CpcbFeed | null> {
  const feed = await fetchPaged({ city: feedCity, limit: PAGE_SIZE })
  if (!feed || !feed.records.length) {
    // city genuinely absent from the feed (or gateway down) — nothing to store
    return null
  }
  return feed
}

/** True when the gateway recently failed for this city (memory first, then the shared store). */
async function negativeMarked(city: string, keyNeg: string): Promise<boolean> {
  const memAt = memCityNeg.get(city)
  if (memAt && Date.now() - memAt < FEED_NEG_TTL_MS) return true
  if (memAt) memCityNeg.delete(city)
  try {
    const env = await cacheGet<{ neg?: boolean }>(keyNeg)
    if (env?.v?.neg && Date.now() - env.at < FEED_NEG_TTL_MS) return true
  } catch { /* the shared marker is an optimisation */ }
  return false
}

/** Remember a failed gateway attempt so cold fetches skip the timeout chain. */
async function markNegative(city: string, keyNeg: string): Promise<void> {
  memCityNeg.set(city, Date.now())
  try {
    await cachePut(keyNeg, { neg: true })
  } catch { /* memory marker still works on this instance */ }
}

/** Clear the negative marker after a successful fetch (all tiers). */
async function clearNegative(city: string, keyNeg: string): Promise<void> {
  memCityNeg.delete(city)
  try {
    await cachePut(keyNeg, { neg: false })
  } catch { /* best-effort */ }
}

/**
 * Official CPCB records for ONE feed city — the unit `officialForCoords`
 * and the compare page both run on. Fresh for CPCB_TTL_MS (15 min),
 * served stale for 6 h when the gateway is down, shared across serverless
 * instances via DataCache.
 */
export async function getCityFeed(feedCity: string): Promise<CpcbFeed | null> {
  const city = feedCity.trim()
  if (!city) return null
  const key = cityCacheKey(city)
  const keyNeg = cityNegKey(city)

  const mem = memCity.get(city)
  if (mem && Date.now() - mem.ts < CPCB_TTL_MS) return mem.feed

  const running = memCityInflight.get(city)
  if (running) return running

  const job = (async (): Promise<CpcbFeed | null> => {
    // NEGATIVE CACHE: a recent gateway failure short-circuits the whole chain
    // (before even reading the last-good row) — cold fetches stay fast while
    // data.gov.in is down, and the model path takes over, clearly labelled.
    if (await negativeMarked(city, keyNeg)) return null

    const env = await cacheGet<{ feed: CpcbFeed }>(key)
    if (env && Date.now() - env.at < CPCB_TTL_MS) {
      memCity.set(city, { feed: env.v.feed, ts: env.at })
      return env.v.feed
    }
    try {
      const fresh = await fetchCityRecords(city)
      if (fresh) {
        memCity.set(city, { feed: fresh, ts: Date.now() })
        await cachePut(key, { feed: fresh })
        await clearNegative(city, keyNeg)
        return fresh
      }
    } catch { /* fall through to stale */ }
    // gateway down / city vanished — remember the failure, then serve the
    // last-good snapshot while it is young enough
    await markNegative(city, keyNeg)
    if (env && Date.now() - env.at < FEED_STALE_OK_MS) {
      memCity.set(city, { feed: env.v.feed, ts: env.at })
      return env.v.feed
    }
    return null
  })()

  memCityInflight.set(city, job)
  try {
    return await job
  } finally {
    memCityInflight.delete(city)
  }
}

// ------------------------------------------------------------------ whole-feed (diagnostics)

const FEED_KEY = 'cpcb:feed:v1'
let memFeed: { feed: CpcbFeed; ts: number } | null = null
let memFeedInflight: Promise<CpcbFeed | null> | null = null

async function fetchFeed(): Promise<CpcbFeed | null> {
  const feed = await fetchPaged({ limit: 1000 })
  if (!feed || !feed.records.length) return null
  memFeed = { feed, ts: Date.now() }
  await cachePut(FEED_KEY, { feed }) // siblings reuse it until it goes stale
  return feed
}

/**
 * Whole-feed snapshot (unpaged, unfiltered) — diagnostics/health only; the
 * serving paths use the city-scoped getCityFeed(). Never throws.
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
    const json = await fetchJson<{ records?: unknown[] }>(feedUrl({ limit: 1, offset: 0 }), 5000, 'CPCB probe', AUTH_HEADERS[authStyle])
    const ok = !(json && typeof json === 'object' && 'error' in (json as Record<string, unknown>))
    const out = { ok, latencyMs: Date.now() - t0, records: ok && Array.isArray(json.records) ? json.records.length : null }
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
 *  3. null → caller keeps the CPCB-indexed model estimate.
 */
export async function officialForCoords(lat: number, lon: number): Promise<OfficialAqi | null> {
  const near = nearestCity(lat, lon)
  const feedCity = feedCityName(near.city.id, near.city.name)
  const feed = await getCityFeed(feedCity)
  if (!feed) return null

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
