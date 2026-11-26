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
import { bindKvStore, kvServe, type KvStore } from './kv-cache'
import { buildAirQuality, buildCompare, buildGeocode, resolveLocation } from './air-data-core'
import type { CompareRow, GeoResult } from './air-data-core'

/* --------------------------------------------------------- SQLite adapter */

const prismaStore: KvStore = {
  async get(key) {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key } })
    if (!row) return null
    // kv-cache speaks in {v, at} envelopes; the table stores payload + epoch
    // (updatedAt is a BigInt column — convert to millis number for the engine)
    return JSON.stringify({ v: JSON.parse(row.payload), at: Number(row.updatedAt) })
  },
  async put(key, value) {
    await ensureSchema()
    const env = JSON.parse(value) as { v: unknown; at: number }
    const payload = JSON.stringify(env.v)
    await db.dataCache.upsert({
      where: { key },
      create: { key, payload, updatedAt: BigInt(env.at) },
      update: { payload, updatedAt: BigInt(env.at) },
    })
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

export type AfterFn = (fn: () => Promise<void> | void) => void

/* ------------------------------------------------------------- public API */

/** Cache key for one place's air snapshot (2 dp grid — ~1 km resolution). */
export function airCacheKey(lat: number, lon: number): string {
  return `data:aq:${lat.toFixed(2)},${lon.toFixed(2)}`
}

/** Resolves the place + cache key the same way the route does. */
export function airKeyFromParams(params: URLSearchParams): { key: string; lat: number; lon: number } {
  const { lat, lon } = resolveLocation(params.get('city'), params.get('lat'), params.get('lon'))
  return { key: airCacheKey(lat, lon), lat, lon }
}

export async function getAirQuality(
  params: URLSearchParams,
  after?: AfterFn,
): Promise<{ value: Awaited<ReturnType<typeof buildAirQuality>>; revalidating: boolean; state: 'hit' | 'compute' | 'stale'; updatedAt: number }> {
  bindOnce()
  const { key } = airKeyFromParams(params)
  const { value, meta } = await kvServe(key, {
    ttlMs: TTL_AIR,
    staleMs: STALE_AIR,
    fetcher: () => buildAirQuality(params),
    schedule: after,
  })
  return { value, revalidating: meta.revalidating, state: meta.state, updatedAt: meta.updatedAt }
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
