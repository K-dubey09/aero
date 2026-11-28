/**
 * Backend data store — users are ALWAYS served from here.
 *
 * Every public read (air quality, city comparison, geocoding) goes through the
 * two-tier kv-cache:
 *
 *   fresh   → answered from our memory / SQLite cache; upstream never touched
 *   stale   → answered instantly from cache while a background refresh runs
 *             (`after()` keeps the serverless function alive until it lands)
 *   cold    → the ONLY case that awaits Open-Meteo (first visitor for a place)
 *
 * The result: request traffic can never exhaust upstream API budgets — one
 * fetch per place per refresh period, regardless of how many users ask.
 */
import { db, ensureSchema } from './db'
import { bindKvStore, kvServe, kvRefresh, type KvStore } from './kv-cache'
import { buildAirQuality, buildCompare, buildGeocode, resolveLocation } from './air-data-core'
import type { CompareRow, GeoResult } from './air-data-core'
import { queueAqiBriefFromCache } from './rag'

/* --------------------------------------------------------- SQLite adapter */

const prismaStore: KvStore = {
  async get(key) {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key } })
    if (!row) return null
    // kv-cache speaks in {v, at} envelopes; the table stores payload + ISO
    // timestamp (converted to millis for the engine; see db.ts for why TEXT)
    const at = Date.parse(row.updatedAt)
    return JSON.stringify({ v: JSON.parse(row.payload), at: Number.isFinite(at) ? at : 0 })
  },
  async put(key, value) {
    await ensureSchema()
    const env = JSON.parse(value) as { v: unknown; at: number }
    const payload = JSON.stringify(env.v)
    const updatedAt = new Date(Number.isFinite(env.at) ? env.at : Date.now()).toISOString()
    await db.dataCache.upsert({
      where: { key },
      create: { key, payload, updatedAt },
      update: { payload, updatedAt },
    })
    // "new AQI data entered" trigger: every fresh snapshot that lands in the
    // backend DB feeds the RAG store (fire-and-forget; the body hash dedupes
    // unchanged numbers, so this embeds only when the air actually moved)
    queueAqiBriefFromCache(key, env.v)
  },
}

let bound = false
function bindOnce(): void {
  if (!bound) {
    bound = true
    bindKvStore(prismaStore)
  }
}

/* ------------------------------------------------------------------ TTLs */

/** fresh window for a place's air snapshot (upstream data itself is hourly) */
const TTL_AIR = 10 * 60 * 1000
const TTL_COMPARE = 10 * 60 * 1000
const TTL_GEO = 24 * 60 * 60 * 1000
/** how long a stale copy may still answer while a refresh runs */
const STALE_AIR = 6 * 60 * 60 * 1000
const STALE_COMPARE = 6 * 60 * 60 * 1000
const STALE_GEO = 7 * 24 * 60 * 60 * 1000

export type AfterFn = (fn: () => Promise<unknown> | void) => void

/* ------------------------------------------------------------- public API */

/** Cache key for one place's air snapshot (2 dp grid — ~1 km resolution). */
export function airCacheKey(lat: number, lon: number): string {
  return `data:aq:${lat.toFixed(2)},${lon.toFixed(2)}`
}

/** Resolves the place + cache key the same way the route does. */
export function airKeyFromParams(params: URLSearchParams): { key: string; lat: number; lon: number } {
  const { lat, lon } = resolveLocation(params.get('city'), params.get('lat'), params.get('lon'))
  return { key: airCacheKey(lat, lon), lat: lat, lon: lon }
}

/* --------------------------------------------------- user-driven refreshing */

/** Minimum gap between two HARD upstream fetches of the same place. */
const HARD_REFRESH_MIN_GAP_MS = 30_000
const lastHardRefresh = new Map<string, number>()

export interface AirQualityRead {
  value: Awaited<ReturnType<typeof buildAirQuality>>
  revalidating: boolean
  state: 'hit' | 'compute' | 'stale'
  updatedAt: number
}

/**
 * The one read path for air quality:
 *
 *   default        → serve the backend cache; stale copies revalidate in the
 *                    background after the response (stale-while-revalidate)
 *   opts.refresh=1 → serve the cache NOW and schedule a background refresh
 *                    even when fresh (the frontend's Refresh button — the
 *                    user re-asks the backend, never the upstream directly)
 *   opts.hard=true → the ONLY mode that awaits a fresh upstream fetch, then
 *                    stores it in the backend DB before answering (the
 *                    frontend's Hard Refresh button). Rate-guarded to one
 *                    fetch per place per 30 s.
 */
export async function getAirQuality(
  params: URLSearchParams,
  after?: AfterFn,
  opts: { hard?: boolean; refresh?: boolean } = {},
): Promise<AirQualityRead> {
  bindOnce()
  const { key } = airKeyFromParams(params)
  const serveOpts = {
    ttlMs: TTL_AIR,
    staleMs: STALE_AIR,
    fetcher: () => buildAirQuality(params),
    schedule: after,
  }

  if (opts.hard) {
    const last = lastHardRefresh.get(key) ?? 0
    if (Date.now() - last < HARD_REFRESH_MIN_GAP_MS) {
      // too soon after the previous hard pull — answer from the store instead
      const { value, meta } = await kvServe(key, serveOpts)
      return { value: value, revalidating: meta.revalidating, state: meta.state, updatedAt: meta.updatedAt }
    }
    lastHardRefresh.set(key, Date.now())
    const value = await kvRefresh(key, serveOpts) // fetch → store in DB → answer
    return { value: value, revalidating: false, state: 'compute', updatedAt: Date.now() }
  }

  if (opts.refresh && !after) {
    // no after() available (e.g. cron contexts): do a floating SWR refresh
    const { value, meta } = await kvServe(key, serveOpts)
    if (!meta.revalidating) void kvRefresh(key, serveOpts).catch(() => undefined)
    return { value: value, revalidating: true, state: meta.state, updatedAt: meta.updatedAt }
  }

  const { value, meta } = await kvServe(key, serveOpts)
  if (opts.refresh && !meta.revalidating) {
    // explicit Refresh button on a fresh copy — schedule the revalidation anyway
    void kvRefresh(key, serveOpts).catch(() => undefined)
    return { value: value, revalidating: true, state: meta.state, updatedAt: meta.updatedAt }
  }
  return { value: value, revalidating: meta.revalidating, state: meta.state, updatedAt: meta.updatedAt }
}

export async function getCompare(
  idsParam: string | null,
  after?: AfterFn,
): Promise<{ value: CompareRow[]; revalidating: boolean; state: 'hit' | 'compute' | 'stale'; updatedAt: number }> {
  bindOnce()
  const ids = idsParam ? idsParam.split(',').filter(Boolean).sort().join(',') : 'all'
  const { value, meta } = await kvServe(`data:cmp:${ids}`, {
    ttlMs: TTL_COMPARE,
    staleMs: STALE_COMPARE,
    fetcher: () => buildCompare(idsParam),
    schedule: after,
  })
  return { value, revalidating: meta.revalidating, state: meta.state, updatedAt: meta.updatedAt }
}

export async function getGeocode(
  q: string,
  after?: AfterFn,
): Promise<{ value: { results: GeoResult[] }; revalidating: boolean; state: 'hit' | 'compute' | 'stale'; updatedAt: number }> {
  bindOnce()
  const query = q.trim().slice(0, 80).toLowerCase()
  const { value, meta } = await kvServe(`data:geo:${query}`, {
    ttlMs: TTL_GEO,
    staleMs: STALE_GEO,
    fetcher: () => buildGeocode(q),
    schedule: after,
  })
  return { value, revalidating: meta.revalidating, state: meta.state, updatedAt: meta.updatedAt }
}

/* ------------------------------------------------- background refresh bridge */

/**
 * Refresh one hot cache key in the background — the periodic server refresher
 * and cron warm-up call this. The key prefix decides which upstream builder
 * runs; unknown prefixes are ignored. Returns true when a refresh ran.
 */
export async function refreshKey(key: string): Promise<boolean> {
  bindOnce()

  if (key.startsWith('data:aq:')) {
    const [latS, lonS] = key.slice('data:aq:'.length).split(',')
    const lat = Number(latS)
    const lon = Number(lonS)
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false
    const params = new URLSearchParams({ lat: String(lat), lon: String(lon) })
    await kvRefresh(key, { ttlMs: TTL_AIR, staleMs: STALE_AIR, fetcher: () => buildAirQuality(params) })
    return true
  }

  if (key.startsWith('data:cmp:')) {
    const ids = key.slice('data:cmp:'.length)
    await kvRefresh(key, {
      ttlMs: TTL_COMPARE,
      staleMs: STALE_COMPARE,
      fetcher: () => buildCompare(ids === 'all' ? null : ids),
    })
    return true
  }

  if (key.startsWith('data:geo:')) {
    const q = key.slice('data:geo:'.length)
    await kvRefresh(key, { ttlMs: TTL_GEO, staleMs: STALE_GEO, fetcher: () => buildGeocode(q) })
    return true
  }

  return false // AI keys refresh lazily on read / via cron — never on a timer
}
