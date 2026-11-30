/**
 * @module user-cache
 * The USER-DATA side of the v4.9 data plane — family members, saved places
 * and per-user agent settings cached in the shared Upstash tier with a LONG
 * retention window, under a deliberately different contract from the air
 * data plane:
 *
 *   AIR DATA (data-store)      DB mirrors the upstream; TTL expiry or a hard
 *                              refresh means "go re-fetch the world".
 *   USER DATA (this module)    The DATABASE is the source of truth. Rows are
 *                              only ever written when the user actually
 *                              changes something — a read or a page reload
 *                              NEVER mutates the database.
 *
 * The policy, exactly:
 *   - read            → Redis first (~1 ms); a miss falls through to the DB
 *                       loader and repopulates Redis (long TTL). Redis lost?
 *                       The DB answers and Redis warms back up.
 *   - hard refresh    → Redis is BYPASSED on the read: the loader (DB) runs
 *                       even while the Redis copy still has TTL left, and the
 *                       fresh result is written back to Redis afterwards.
 *   - user mutation   → the DB write happens FIRST (source of truth), then
 *                       the fresh rows are written into Redis TOO, so both
 *                       layers agree immediately.
 *   - failures        → always fail-soft: a broken Redis costs a DB read and
 *                       nothing else; loaders never see this module throw.
 *
 * PRIVACY INVARIANT (enforced by the callers, documented here): only
 * CIPHERTEXT rows enter Redis. Family names / conditions / labels are
 * AES-256-GCM encrypted by src/lib/crypto.ts BEFORE this module is called —
 * the shared cache never holds plaintext personal data, preserving the
 * "encrypted at rest everywhere outside the process" guarantee.
 */

import { redisDel, redisGet, redisSet } from './redis'

/** "user db may last more" — 24 h retention, invalidated/replaced on change. */
export const USER_CACHE_TTL_SEC = 24 * 60 * 60

/** L2 namespace — user keys stay disjoint from aero:cache:* and aero:rl:* */
const USER_PREFIX = 'aero:u:'

export function userCacheKey(userId: string, kind: string): string {
  return `${USER_PREFIX}${encodeURIComponent(userId)}:${kind}`
}

export type UserCacheSource = 'redis' | 'db' | 'db-hard'

export interface UserRead<T> {
  value: T
  /** where the answer came from — surfaced for tests + diagnostics */
  source: UserCacheSource
}

/**
 * Read user data through the shared cache.
 *
 * @param uid    stable per-user id (account id / subject id — never an email)
 * @param kind   logical collection name ("family", "locations", …)
 * @param loader the DB read — the source of truth
 * @param opts.hard  true = bypass Redis, read the DB, write Redis back
 */
export async function readUserCache<T>(
  uid: string,
  kind: string,
  loader: () => Promise<T>,
  opts: { hard?: boolean } = {},
): Promise<UserRead<T>> {
  const key = userCacheKey(uid, kind)

  if (!opts.hard) {
    try {
      const raw = await redisGet(key)
      if (raw != null) {
        return { value: JSON.parse(raw) as T, source: 'redis' }
      }
    } catch {
      /* unreadable cached payload — fall through to the DB */
    }
  }

  const value = await loader()
  try {
    await redisSet(key, JSON.stringify(value), USER_CACHE_TTL_SEC)
  } catch {
    /* cache write failure must never fail the read */
  }
  return { value, source: opts.hard ? 'db-hard' : 'db' }
}

/**
 * Write-through after a successful DB mutation: the fresh rows land in Redis
 * TOO ("user changes it → updated in db and redish both"). Fire-and-forget
 * safe — callers may await it, but a failure is swallowed by design because
 * the DB write has already committed (the cache self-heals on the next read).
 */
export async function writeUserCache<T>(uid: string, kind: string, value: T): Promise<void> {
  try {
    await redisSet(userCacheKey(uid, kind), JSON.stringify(value), USER_CACHE_TTL_SEC)
  } catch {
    /* fail-soft — DB is the source of truth */
  }
}

/** Drop the cached copy (defensive path when a read-back is not possible). */
export async function invalidateUserCache(uid: string, kind: string): Promise<void> {
  try {
    await redisDel(userCacheKey(uid, kind))
  } catch {
    /* fail-soft — DB is the source of truth */
  }
}

/** Test hook — nothing to reset beyond what redis.ts resets itself. */
export const USER_CACHE_TTL_SECONDS = USER_CACHE_TTL_SEC
