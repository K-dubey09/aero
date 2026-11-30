/**
 * Backend data store — users are ALWAYS served from here.
 *
 * Every public read (air quality, city comparison, geocoding) goes through
 * the three-tier kv-cache:
 *
 *   L1 memory   fresh   → answered from this instance, instantly
 *   L2 Redis    fresh   → answered from the shared pre-calculated tier
 *                         (written by ANY instance; survives cold starts)
 *   L3 Turso    fresh   → answered from the database, promoted back up
 *   stale anywhere      → answered instantly from cache while a background
 *                         refresh runs (`after()` keeps the serverless
 *                         function alive until it lands)
 *   cold                → the ONLY case that awaits the upstream; the result
 *                         is then calculated once and written into all three
 *                         tiers (delta: the database row is only touched when
 *                         the payload actually changed)
 *
 * The result: request traffic can never exhaust upstream API budgets — one
 * fetch per place per refresh period, regardless of how many users ask.
 */
import { db, ensureSchema } from './db'
import { bindKvStore, bindRedisStore, kvServe, kvRefresh, type KvStore, type RemoteKvStore } from './kv-cache'
import { buildAirQuality, buildCompare, buildGeocode, resolveLocation } from './air-data-core'
import type { CompareRow, GeoResult } from './air-data-core'
import { queueAqiBriefFromCache } from './rag'
import { dataCacheHash, deltaUpsertDataCache } from './data-delta'
import { redisGet as redisCmdGet, redisSet as redisCmdSet } from './redis'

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
    // DELTA WRITE: the atomic, hash-guarded upsert touches the row only when
    // the payload actually changed — identical snapshots cost zero DB writes.
    // "new AQI data entered" trigger: only a REAL change feeds the RAG store
    // (fire-and-forget), so the SLM/NLP corpus updates exactly when the air moved.
    let changed = true
    try {
      const res = await deltaUpsertDataCache(db, key, payload, updatedAt, dataCacheHash(payload))
      changed = res.changed
    } catch {
      // legacy database without the hash column (pre-v4.9) — the plain
      // upsert keeps the write path alive until ensureSchema upgrades it
      await db.dataCache.upsert({
        where: { key },
        create: { key, payload, updatedAt },
        update: { payload, updatedAt },
      })
    }
    if (changed) queueAqiBriefFromCache(key, env.v)
  },
}

/* ---------------------------------------------------------- Redis adapter */

/** L2 namespace — keeps cache keys disjoint from aero:rl:* and aero:u:* */
const REDIS_PREFIX = 'aero:cache:'

const redisStore: RemoteKvStore = {
  async get(key) {
    return redisCmdGet(REDIS_PREFIX + key)
  },
  async put(key, value, ttlSec) {
    await redisCmdSet(REDIS_PREFIX + key, value, ttlSec)
  },
}

let bound = false
/**
 * Idempotent data-plane binding — wires the L3 (database) and L2 (Redis)
 * stores into the kv-cache engine. Called automatically on every read path;
 * diagnostics surfaces (ai-status) may also call it to report the REAL tier
 * state before any data request has run.
 */
export function bindDataPlane(): void {
  if (!bound) {
    bound = true
    bindKvStore(prismaStore)
    bindRedisStore(redisStore)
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
/**
 * Redis RETENTION windows (the freshness decision still comes from the
 * envelope's `at`). AQI / rank / prediction data: 10-15 minutes per the
 * freshness policy — 900 s covers the 10-min fresh window plus the first
 * minutes of stale-serve. Geocode results barely move: 24 h.
 */
const REDIS_TTL_AIR_SEC = 15 * 60
const REDIS_TTL_COMPARE_SEC = 15 * 60
const REDIS_TTL_GEO_SEC = 24 * 60 * 60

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
  bindDataPlane()
  const { key } = airKeyFromParams(params)
  const serveOpts = {
    ttlMs: TTL_AIR,
    staleMs: STALE_AIR,
    redisTtlSec: REDIS_TTL_AIR_SEC,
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
    // the ONLY awaited upstream path: fetch → calculate → write Redis + DB
    // (delta) → answer. The frontend's Hard Refresh button re-asks OUR
    // backend, never the upstream directly.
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
  bindDataPlane()
  const ids = idsParam ? idsParam.split(',').filter(Boolean).sort().join(',') : 'all'
  const { value, meta } = await kvServe(`data:cmp:${ids}`, {
    ttlMs: TTL_COMPARE,
    staleMs: STALE_COMPARE,
    redisTtlSec: REDIS_TTL_COMPARE_SEC,
    fetcher: () => buildCompare(idsParam),
    schedule: after,
  })
  return { value, revalidating: meta.revalidating, state: meta.state, updatedAt: meta.updatedAt }
}

export async function getGeocode(
  q: string,
  after?: AfterFn,
): Promise<{ value: { results: GeoResult[] }; revalidating: boolean; state: 'hit' | 'compute' | 'stale'; updatedAt: number }> {
  bindDataPlane()
  const query = q.trim().slice(0, 80).toLowerCase()
  const { value, meta } = await kvServe(`data:geo:${query}`, {
    ttlMs: TTL_GEO,
    staleMs: STALE_GEO,
    redisTtlSec: REDIS_TTL_GEO_SEC,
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
  bindDataPlane()

  if (key.startsWith('data:aq:')) {
    const [latS, lonS] = key.slice('data:aq:'.length).split(',')
    const lat = Number(latS)
    const lon = Number(lonS)
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false
    const params = new URLSearchParams({ lat: String(lat), lon: String(lon) })
    await kvRefresh(key, {
      ttlMs: TTL_AIR,
      staleMs: STALE_AIR,
      redisTtlSec: REDIS_TTL_AIR_SEC,
      fetcher: () => buildAirQuality(params),
    })
    return true
  }

  if (key.startsWith('data:cmp:')) {
    const ids = key.slice('data:cmp:'.length)
    await kvRefresh(key, {
      ttlMs: TTL_COMPARE,
      staleMs: STALE_COMPARE,
      redisTtlSec: REDIS_TTL_COMPARE_SEC,
      fetcher: () => buildCompare(ids === 'all' ? null : ids),
    })
    return true
  }

  if (key.startsWith('data:geo:')) {
    const q = key.slice('data:geo:'.length)
    await kvRefresh(key, {
      ttlMs: TTL_GEO,
      staleMs: STALE_GEO,
      redisTtlSec: REDIS_TTL_GEO_SEC,
      fetcher: () => buildGeocode(q),
    })
    return true
  }

  return false // AI keys refresh lazily on read / via cron — never on a timer
}
