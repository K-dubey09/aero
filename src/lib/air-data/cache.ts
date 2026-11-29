/**
 * @module air-data/cache
 * In-process TTL cache shared by every air-data builder (snapshot, compare,
 * geocode). Mirrors the mini-service convention: 10 min for air/compare
 * payloads, 24 h for geocoding. Bounded — the oldest entries are evicted
 * when the map grows past 300 keys.
 */

interface CacheEntry { data: unknown; ts: number }
const CACHE = new Map<string, CacheEntry>()

export function cacheGet<T>(key: string, ttlMs: number): T | null {
  const hit = CACHE.get(key)
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data as T
  if (hit) CACHE.delete(key)
  return null
}

/** True when a key exists at all — lets callers distinguish a cached `null`
 *  result (negative caching) from a missing entry. */
export function cacheHas(key: string): boolean {
  return CACHE.has(key)
}

export function cacheSet(key: string, data: unknown) {
  if (CACHE.size > 300) {
    const oldest = [...CACHE.entries()].sort((a, b) => a[1].ts - b[1].ts).slice(0, 50)
    for (const [k] of oldest) CACHE.delete(k)
  }
  CACHE.set(key, { data, ts: Date.now() })
}

export const TTL_AQ = 10 * 60 * 1000
export const TTL_COMPARE = 10 * 60 * 1000
export const TTL_GEO = 24 * 60 * 60 * 1000
export const TTL_REVERSE_GEO = 24 * 60 * 60 * 1000
