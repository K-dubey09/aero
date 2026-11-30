/**
 * Three-tier backend cache — the heart of the "serve pre-calculated data, never
 * hammer the upstream" architecture.
 *
 *   L1  process memory        — instant, per instance, for hot reads
 *   L2  Upstash Redis         — deployment-wide, pre-calculated, TTL'd
 *                               (v4.9: survives cold starts, shared across
 *                               every serverless instance, optional)
 *   L3  SQLite "DataCache"    — permanent source of truth for cached data
 *
 * Behaviour on every read:
 *   fresh (L1/L2/L3)  → served immediately; upstream is never touched
 *   stale             → served immediately from cache AND a background
 *                       refresh is scheduled (stale-while-revalidate), so the
 *                       user never waits on Open-Meteo after the first hit
 *   cold miss         → the only case that awaits the upstream fetcher
 *
 * Promotion is upward: an L2/L3 hit is copied into the tiers above it, so one
 * instance's fetch warms every other instance's next read. Every write goes
 * DOWN into all available tiers in the RESILIENT ORDER memory → database →
 * Redis: the database (source of truth) commits FIRST, the shared cache is
 * overwritten only after that commit lands, and readers are never blocked in
 * between (stale copies keep answering while a refresh runs).
 * A HARD REFRESH NEVER WRITES USER DATA: the air plane re-pulls the upstream;
 * the user plane (user-cache.ts) re-reads the database instead — reads and
 * page reloads must never mutate the database.
 *
 * All failures are fail-soft: a dead Redis or SQLite still leaves L1 working,
 * a dead upstream still serves the stale copy. Nothing here ever throws to
 * the caller except the cold fetcher itself.
 *
 * Pure helpers are exported for unit tests; the DB and Redis stores are
 * swappable so tests run against in-memory maps.
 */

/* ------------------------------------------------------------ pure helpers */

export function isFresh(updatedAt: number, ttlMs: number, now = Date.now()): boolean {
  return Number.isFinite(updatedAt) && now - updatedAt < ttlMs
}

export function isStaleUsable(updatedAt: number, staleMs: number, now = Date.now()): boolean {
  return Number.isFinite(updatedAt) && now - updatedAt < staleMs
}

/** Validates a parsed cache envelope before it reaches the app. */
export function isValidEnvelope<T>(env: unknown): env is { v: T; at: number } {
  return (
    !!env &&
    typeof env === 'object' &&
    typeof (env as { at?: unknown }).at === 'number' &&
    (env as { v?: unknown }).v !== undefined
  )
}

/* ------------------------------------------------------------ storage ports */

export interface KvStore {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

/**
 * The shared Redis tier port — string envelopes exactly like KvStore plus a
 * per-key TTL (Redis expires the entry itself; the freshness decision still
 * comes from the envelope's `at` timestamp, so TTLs here are retention
 * windows, not correctness boundaries). Injected by the data layer so this
 * module stays free of network/Redis imports.
 */
export interface RemoteKvStore {
  get(key: string): Promise<string | null>
  put(key: string, value: string, ttlSec: number): Promise<void>
}

/** In-process JSON string cache (mirrors the L2 interface). */
export function memoryStore(maxEntries = 200): KvStore & { size: () => number; clear: () => void } {
  const mem = new Map<string, { v: string; ts: number }>()
  return {
    async get(key) {
      const hit = mem.get(key)
      if (!hit) return null
      // opportunistically drop long-dead entries
      if (Date.now() - hit.ts > 6 * 60 * 60_000) {
        mem.delete(key)
        return null
      }
      return hit.v
    },
    async put(key, value) {
      if (mem.size >= maxEntries) {
        const oldest = [...mem.entries()].sort((a, b) => a[1].ts - b[1].ts)[0]
        if (oldest) mem.delete(oldest[0])
      }
      mem.set(key, { v: value, ts: Date.now() })
    },
    size: () => mem.size,
    clear: () => mem.clear(),
  }
}

/* ------------------------------------------------------------ kv cache core */

export interface KvServeState {
  /** hit = fresh from cache · compute = freshly fetched · stale = stale copy served while a refresh runs */
  state: 'hit' | 'compute' | 'stale'
  /** true when a background refresh was scheduled for this read */
  revalidating: boolean
  /** when the served copy was fetched (epoch millis) */
  updatedAt: number
}

interface ServeOpts<T> {
  ttlMs: number
  /** how long a stale copy may still be served while revalidating (default 6 h) */
  staleMs?: number
  /** Redis retention window for this key (default: ttlMs + 5 min buffer) —
   *  the air plane passes 900 s so AQI/rank/prediction data lives 10-15 min */
  redisTtlSec?: number
  fetcher: () => Promise<T>
  /** run a callback after the response is sent (e.g. next/server `after`) */
  schedule?: (fn: () => Promise<unknown> | void) => void
}

const memory = memoryStore()
const inflight = new Map<string, Promise<unknown>>()
/** keys served recently — the long-running refresher keeps these warm */
const hotKeys = new Map<string, number>()
const MAX_HOT_KEYS = 120

let l2: KvStore | null | 'broken' = null
let l2Warned = false
let redis: RemoteKvStore | null = null
let redisWarned = false
/**
 * Broken-state bookkeeping with TIME-BASED RECOVERY: a Redis blip must never
 * become a permanent downgrade on long-running containers (Render/Docker).
 * After a failure the tier stands down for REDIS_RECOVERY_MS, then the very
 * next read/write silently retries it — serverless instances recycle into a
 * fresh process anyway, so this only ever matters to persistent hosts.
 */
let redisBroken = false
let redisBrokenAt = 0
let redisRecoveryMs = 60_000

/** Injected by the data layer (keeps this module free of Prisma imports). */
export function bindKvStore(store: KvStore | null): void {
  l2 = store ?? 'broken'
}

/** Injected by the data layer — the shared Upstash tier (null = disabled). */
export function bindRedisStore(store: RemoteKvStore | null): void {
  redis = store
  redisBroken = false
  redisBrokenAt = 0
}

function redisUsable(): boolean {
  if (redis === null) return false
  if (!redisBroken) return true
  if (Date.now() - redisBrokenAt > redisRecoveryMs) {
    redisBroken = false // cooldown elapsed — give the tier another chance
    return true
  }
  return false
}

function markRedisBroken(err: unknown, warn: boolean): void {
  redisBroken = true
  redisBrokenAt = Date.now()
  if (warn && !redisWarned) {
    redisWarned = true
    console.warn('[kv-cache] redis tier unavailable:', err instanceof Error ? err.message : err)
  } else if (!warn) {
    console.warn('[kv-cache] redis tier write failed:', err instanceof Error ? err.message : err)
  }
}

async function redisGet(key: string): Promise<string | null> {
  if (!redisUsable() || redis === null) return null
  try {
    return await redis.get(key)
  } catch (err) {
    markRedisBroken(err, true)
    return null
  }
}

async function redisPut(key: string, value: string, ttlSec: number): Promise<void> {
  if (!redisUsable() || redis === null) return
  try {
    await redis.put(key, value, ttlSec)
  } catch (err) {
    markRedisBroken(err, false)
  }
}

async function dbGet(key: string): Promise<string | null> {
  if (l2 === 'broken' || l2 === null) return null
  try {
    return await l2.get(key)
  } catch (err) {
    if (!l2Warned) {
      l2Warned = true
      console.warn('[kv-cache] persistent cache unavailable:', err instanceof Error ? err.message : err)
    }
    l2 = 'broken'
    return null
  }
}

async function dbPut(key: string, value: string): Promise<void> {
  if (l2 === 'broken' || l2 === null) return
  try {
    await l2.put(key, value)
  } catch (err) {
    console.warn('[kv-cache] persistent cache write failed:', err instanceof Error ? err.message : err)
  }
}

/** Registers a served key so the periodic refresher keeps it warm. */
function noteHotKey(key: string): void {
  hotKeys.set(key, Date.now())
  if (hotKeys.size > MAX_HOT_KEYS) {
    const oldest = [...hotKeys.entries()].sort((a, b) => a[1] - b[1])[0]
    if (oldest) hotKeys.delete(oldest[0])
  }
}

/** Snapshot of recently served keys (oldest first). */
export function hotKeyList(): string[] {
  return [...hotKeys.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k)
}

/** Test/ops hook — clears L1, hot keys, inflight tracking and the L2/L3 bindings. */
export function __resetKvCache(): void {
  memory.clear()
  hotKeys.clear()
  inflight.clear()
  if (l2 !== 'broken') l2 = null
  l2Warned = false
  redis = null
  redisWarned = false
  redisBroken = false
  redisBrokenAt = 0
}

/** Test hook — overrides the Redis recovery cooldown; returns the old value. */
export function __setRedisRecoveryForTests(ms: number): number {
  const prev = redisRecoveryMs
  redisRecoveryMs = ms
  return prev
}

/* ----------------------------------------------------------------- public */


/**
 * The one read path every backend route uses.
 *
 * - fresh in L1/L2                → { state:'hit' }
 * - stale but usable              → serve it, schedule a revalidation
 * - cold                          → await the fetcher once, cache the result
 */
export async function kvServe<T>(
  key: string,
  opts: ServeOpts<T>,
  now = Date.now(),
): Promise<{ value: T; meta: KvServeState }> {
  noteHotKey(key)
  const staleMs = opts.staleMs ?? 6 * 60 * 60_000
  const redisTtlSec = opts.redisTtlSec ?? Math.max(60, Math.round(opts.ttlMs / 1000) + 300)

  // L1
  const l1raw = await memory.get(key)
  if (l1raw) {
    const env = safeParse(l1raw)
    if (env && isFresh(env.at, opts.ttlMs, now)) {
      return { value: env.v as T, meta: { state: 'hit', revalidating: false, updatedAt: env.at } }
    }
  }

  // L2 — the shared Redis tier: one instance's fetch pre-warms every other
  // instance and every cold start. A fresh hit is promoted to L1; a stale
  // hit still answers instantly while the refresh runs.
  const redisRaw = await redisGet(key)
  if (redisRaw) {
    const env = safeParse(redisRaw)
    if (env && isStaleUsable(env.at, staleMs, now)) {
      void memory.put(key, redisRaw)
      const fresh = isFresh(env.at, opts.ttlMs, now)
      let revalidating = false
      if (!fresh) {
        revalidating = true
        scheduleRefresh(key, opts, env.at)
      }
      return {
        value: env.v as T,
        meta: { state: fresh ? 'hit' : 'stale', revalidating, updatedAt: env.at },
      }
    }
  }

  // L3 — permanent tier; a hit is promoted into Redis and memory so the
  // next read (here or on any instance) never waits on the database again
  const l2raw = await dbGet(key)
  if (l2raw) {
    const env = safeParse(l2raw)
    if (env && isStaleUsable(env.at, staleMs, now)) {
      // promote upward: memory for this instance, Redis for every instance
      void memory.put(key, l2raw)
      void redisPut(key, l2raw, redisTtlSec)
      const fresh = isFresh(env.at, opts.ttlMs, now)
      let revalidating = false
      if (!fresh) {
        revalidating = true
        scheduleRefresh(key, opts, env.at)
      }
      return {
        value: env.v as T,
        meta: { state: fresh ? 'hit' : 'stale', revalidating, updatedAt: env.at },
      }
    }
  }

  // cold — the only path that awaits the upstream. SINGLE-FLIGHT: concurrent
  // cold callers share ONE fetch through the same inflight map kvRefresh
  // uses — 25 simultaneous first-visits must hammer the upstream exactly
  // once, not 25 times (the audit's thundering-herd finding, fixed here).
  const existing = inflight.get(key) as Promise<T> | undefined
  if (existing) {
    const value = await existing
    const raw = await memory.get(key)
    const env2 = raw ? safeParse(raw) : null
    return { value, meta: { state: 'compute', revalidating: false, updatedAt: env2?.at ?? Date.now() } }
  }

  const job = (async () => {
    const value = await opts.fetcher()
    const raw = JSON.stringify({ v: value, at: Date.now() })
    await memory.put(key, raw)
    // RESILIENT WRITE ORDER — database FIRST, cache second: the delta upsert
    // is the moment the change is real (it fires the RAG re-embed trigger),
    // so the source of truth commits before the shared tier advertises the
    // new snapshot. A sibling instance already serves the pre-calculated copy
    // on its next read; a reader mid-transition is never blocked either — the
    // stale copy kept answering while this write ran.
    await dbPut(key, raw)
    await redisPut(key, raw, redisTtlSec)
    return value
  })()
  inflight.set(key, job as Promise<unknown>)
  try {
    const value = await job
    return { value, meta: { state: 'compute', revalidating: false, updatedAt: Date.now() } }
  } finally {
    inflight.delete(key)
  }
}

/**
 * Force-refresh a key (background jobs, cron warm-up, the periodic refresher).
 * In-flight refreshes are deduped — concurrent callers share one fetch.
 * Rejects when the upstream fetch fails (callers decide whether to swallow).
 */
export async function kvRefresh<T>(key: string, opts: ServeOpts<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined
  if (existing) return existing

  const job: Promise<T> = (async () => {
    const value = await opts.fetcher()
    const raw = JSON.stringify({ v: value, at: Date.now() })
    await memory.put(key, raw)
    // write-down in the RESILIENT ORDER: refreshes (hard refresh, cron
    // prefetch, the periodic refresher) commit the DATABASE first — the
    // hash-guarded delta upsert touches the row only when the payload truly
    // changed and fires the "new AQI data entered" RAG trigger — and only
    // then overwrite the shared Redis tier. In the DB→Redis window every
    // reader is still served instantly: fresh cache copies, or the updated
    // database itself once that tier is consulted — never a blocked request.
    await dbPut(key, raw)
    await redisPut(key, raw, opts.redisTtlSec ?? Math.max(60, Math.round(opts.ttlMs / 1000) + 300))
    return value
  })()
  inflight.set(key, job)
  try {
    return await job
  } catch (err) {
    console.warn(
      `[kv-cache] refresh failed for ${key}:`,
      err instanceof Error ? err.message : err,
    )
    throw err instanceof Error ? err : new Error(String(err))
  } finally {
    inflight.delete(key)
  }
}

/**
 * Fire-and-forget revalidation used by kvServe's stale path.
 * `opts.schedule` (typically next/server `after`) keeps serverless functions
 * alive until the revalidation completes; without it the promise floats.
 */
function scheduleRefresh<T>(key: string, opts: ServeOpts<T>, _priorAt: number): void {
  if (inflight.has(key)) return
  const job = kvRefresh(key, opts).catch(() => undefined)
  if (opts.schedule) opts.schedule(() => job)
}

/** Diagnostics (surfaced by /api/ai-status). */
export function kvStats(): {
  hotKeys: number
  inflight: number
  persistent: 'ok' | 'memory-only'
  redis: 'ok' | 'disabled' | 'broken'
} {
  return {
    hotKeys: hotKeys.size,
    inflight: inflight.size,
    persistent: l2 && l2 !== 'broken' ? 'ok' : 'memory-only',
    redis: redis === null ? 'disabled' : redisBroken ? 'broken' : 'ok',
  }
}

function safeParse(raw: string): { v: unknown; at: number } | null {
  try {
    const env = JSON.parse(raw) as { v?: unknown; at?: unknown }
    return isValidEnvelope(env) ? env : null
  } catch {
    return null
  }
}
