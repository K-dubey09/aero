/**
 * AI result cache — the reason AeroGuard doesn't burn API quota on every page
 * load.
 *
 * - TTL cache in process memory (per serverless instance; upstream data caches
 *   already make responses cheap to recompute)
 * - single-flight dedupe: N concurrent requests for the same key share ONE
 *   model call
 * - stale-while-error: when the provider fails, the last good result is served
 *   (flagged `stale`) instead of breaking the UI
 * - bounded size with oldest-first eviction
 */

const store = new Map<string, { value: unknown; ts: number }>()
const inflight = new Map<string, Promise<unknown>>()

export interface CachedRead<T> {
  value: T
  /** hit = served from cache · compute = freshly generated · stale = served stale after an error */
  state: 'hit' | 'compute' | 'stale'
}

interface CacheOpts<T> {
  /** how long a value is considered fresh */
  ttlMs: number
  /** how long a stale value may still be served when the provider fails (default 24 h) */
  staleMs?: number
  /** max entries kept (default 400, oldest evicted first) */
  max?: number
  fn: () => Promise<T>
}

export async function cached<T>(key: string, opts: CacheOpts<T>): Promise<CachedRead<T>> {
  const now = Date.now()
  const previous = store.get(key) as { value: T; ts: number } | undefined

  if (previous && now - previous.ts < opts.ttlMs) {
    return { value: previous.value, state: 'hit' }
  }

  const running = inflight.get(key) as Promise<T> | undefined
  if (running) {
    return { value: await running, state: 'compute' }
  }

  const task = (async () => {
    const value = await opts.fn()
    store.set(key, { value, ts: Date.now() })
    evictIfNeeded(opts.max ?? 400)
    return value
  })().finally(() => inflight.delete(key)) as Promise<T>

  inflight.set(key, task)

  try {
    return { value: await task, state: 'compute' }
  } catch (err) {
    if (previous && now - previous.ts < (opts.staleMs ?? 24 * 60 * 60_000)) {
      return { value: previous.value, state: 'stale' }
    }
    throw err
  }
}

function evictIfNeeded(max: number) {
  if (store.size <= max) return
  let oldestKey: string | null = null
  let oldestTs = Infinity
  for (const [k, v] of store) {
    if (v.ts < oldestTs) {
      oldestTs = v.ts
      oldestKey = k
    }
  }
  if (oldestKey) store.delete(oldestKey)
}

/** Store a value computed outside cached() (e.g. a completed chat stream). */
export function putCached(key: string, value: unknown) {
  store.set(key, { value, ts: Date.now() })
  evictIfNeeded(400)
}

/** Read-only lookup — returns a fresh value or null; never runs a compute. */
export function getCached<T = unknown>(key: string, ttlMs: number): T | null {
  const hit = store.get(key) as { value: T; ts: number } | undefined
  if (hit && Date.now() - hit.ts < ttlMs) return hit.value
  return null
}

/** Diagnostic counters (surfaced by /api/ai-status). */
export function cacheStats(): { entries: number; inflight: number } {
  return { entries: store.size, inflight: inflight.size }
}

/** Test hook. */
export function __clearCache() {
  store.clear()
  inflight.clear()
}
