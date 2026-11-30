import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  kvServe,
  kvRefresh,
  bindKvStore,
  bindRedisStore,
  kvStats,
  __setRedisRecoveryForTests,
  __resetKvCache,
  type KvStore,
  type RemoteKvStore,
} from '../../src/lib/kv-cache'

/**
 * The v4.9 three-tier read/write matrix:
 *
 *   L1 memory → L2 Redis (shared, pre-calculated) → L3 DataCache → upstream
 *
 * Every tier promotion and every write-down is verified with injectable
 * fakes — no network, no Prisma.
 */

function fakeDbStore(): KvStore & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    async get(key) { return data.get(key) ?? null },
    async put(key, value) { data.set(key, value) },
  }
}

function fakeRedis(ttlLog: Array<{ key: string; ttl: number }> = []): RemoteKvStore & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    async get(key) { return data.get(key) ?? null },
    async put(key, value, ttlSec) {
      ttlLog.push({ key, ttl: ttlSec })
      data.set(key, value)
    },
  }
}

function envelope(v: unknown, at: number): string {
  return JSON.stringify({ v, at })
}

test('a fresh Redis hit answers without the fetcher and is promoted to L1', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  const ttlLog: Array<{ key: string; ttl: number }> = []
  const rd = fakeRedis(ttlLog)
  bindKvStore(db)
  bindRedisStore(rd)
  rd.data.set('k', envelope('from-redis', Date.now()))
  let fetches = 0
  const { value, meta } = await kvServe('k', {
    ttlMs: 60_000,
    redisTtlSec: 900,
    fetcher: () => { fetches++; throw new Error('must not fetch') },
  })
  assert.equal(value, 'from-redis')
  assert.equal(meta.state, 'hit')
  assert.equal(fetches, 0)
  // promoted into L1: the next read answers from memory even if Redis dies
  rd.data.delete('k')
  const again = await kvServe('k', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'x' })
  assert.equal(again.value, 'from-redis')
  assert.equal(again.meta.state, 'hit')
})

test('a Redis miss falls through to the database tier and REPOPULATES Redis', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  const ttlLog: Array<{ key: string; ttl: number }> = []
  const rd = fakeRedis(ttlLog)
  bindKvStore(db)
  bindRedisStore(rd)
  // the DB holds a fresh snapshot; Redis "lost" it (TTL expiry / flush)
  db.data.set('k', envelope('from-db', Date.now()))
  let fetches = 0
  const { value, meta } = await kvServe('k', {
    ttlMs: 60_000,
    redisTtlSec: 900,
    fetcher: async () => { fetches++; return 'upstream' },
  })
  assert.equal(value, 'from-db')
  assert.equal(meta.state, 'hit')
  assert.equal(fetches, 0, 'the DB answer must never trigger an upstream fetch')
  assert.equal(rd.data.has('k'), true, 'the DB hit is promoted into Redis')
  assert.deepEqual(ttlLog, [{ key: 'k', ttl: 900 }])
  // and the next read now hits Redis
  const again = await kvServe('k', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'upstream' })
  assert.equal(again.value, 'from-db')
  assert.equal(again.meta.state, 'hit')
})

test('a cold miss fetches once, lands the result in Redis AND the database', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  const ttlLog: Array<{ key: string; ttl: number }> = []
  const rd = fakeRedis(ttlLog)
  bindKvStore(db)
  bindRedisStore(rd)
  let fetches = 0
  const { value, meta } = await kvServe('k', {
    ttlMs: 60_000,
    redisTtlSec: 900,
    fetcher: async () => { fetches++; return 'calculated' },
  })
  assert.equal(value, 'calculated')
  assert.equal(meta.state, 'compute')
  assert.equal(fetches, 1)
  assert.equal(rd.data.has('k'), true, 'Redis holds the pre-calculated snapshot')
  assert.equal(db.data.has('k'), true, 'the database holds the permanent copy')
  assert.deepEqual(ttlLog, [{ key: 'k', ttl: 900 }])
})

test('kvRefresh (hard refresh / cron prefetch) writes Redis AND the database', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  const ttlLog: Array<{ key: string; ttl: number }> = []
  const rd = fakeRedis(ttlLog)
  bindKvStore(db)
  bindRedisStore(rd)
  const value = await kvRefresh('k', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'refreshed' })
  assert.equal(value, 'refreshed')
  assert.equal(rd.data.has('k'), true)
  assert.equal(db.data.has('k'), true)
  assert.equal(ttlLog[0]?.ttl, 900)
  // a subsequent read serves the refreshed snapshot from cache
  const read = await kvServe('k', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'should-not-run' })
  assert.equal(read.value, 'refreshed')
  assert.equal(read.meta.state, 'hit')
})

test('a dead Redis tier degrades to the previous two-tier behaviour', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  bindKvStore(db)
  bindRedisStore(null) // Redis not configured on this deployment
  db.data.set('k', envelope('from-db', Date.now()))
  const { value, meta } = await kvServe('k', { ttlMs: 60_000, fetcher: async () => 'upstream' })
  assert.equal(value, 'from-db')
  assert.equal(meta.state, 'hit')
  assert.equal(kvStats().redis, 'disabled')
})

test('a Redis read that THROWS is treated as a miss (fail-soft), DB still answers', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  bindKvStore(db)
  bindRedisStore({
    async get() { throw new Error('connection reset') },
    async put() { throw new Error('connection reset') },
  })
  db.data.set('k', envelope('from-db', Date.now()))
  const { value, meta } = await kvServe('k', { ttlMs: 60_000, fetcher: async () => 'upstream' })
  assert.equal(value, 'from-db')
  assert.equal(meta.state, 'hit')
  assert.equal(kvStats().redis, 'broken')
})

test('kvStats reports the redis tier state alongside the persistent tier', () => {
  __resetKvCache()
  assert.equal(kvStats().redis, 'disabled')
  bindRedisStore(fakeRedis())
  assert.equal(kvStats().redis, 'ok')
})

test('a failed Redis tier RECOVERS after the cooldown — long-running containers heal', async () => {
  __resetKvCache()
  const prev = __setRedisRecoveryForTests(50) // 50 ms cooldown for the test
  const db = fakeDbStore()
  const ttlLog: Array<{ key: string; ttl: number }> = []
  const rd = fakeRedis(ttlLog)
  bindKvStore(db)
  bindRedisStore({
    // calls before the cooldown elapses throw (Redis down); once it has
    // elapsed they succeed again (Redis came back) — get returns a miss,
    // put records the write
    get: (() => {
      if (Date.now() - brokenAt < 50) throw new Error('connection reset')
      return Promise.resolve(null)
    }) as RemoteKvStore['get'],
    put: ((key: string, value: string, ttl: number) => {
      if (Date.now() - brokenAt < 50) throw new Error('connection reset')
      ttlLog.push({ key, ttl })
      rd.data.set(key, value)
      return Promise.resolve()
    }) as RemoteKvStore['put'],
  })
  const brokenAt = Date.now()
  // cold read while Redis is down: fetcher answers, the Redis write fails softly
  const first = await kvServe('k', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'v1' })
  assert.equal(first.value, 'v1')
  assert.equal(rd.data.size, 0, 'the write stood down while Redis was unreachable')
  assert.equal(kvStats().redis, 'broken')
  await new Promise((r) => setTimeout(r, 60)) // let the recovery cooldown elapse
  const second = await kvServe('k2', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'v2' })
  assert.equal(second.value, 'v2')
  assert.equal(kvStats().redis, 'ok', 'the tier recovered after the cooldown')
  __setRedisRecoveryForTests(prev)
  __resetKvCache()
})

/* -------------------------------------------------- v4.10 resilient write order */

function orderRecordingStores(log: string[]): {
  db: KvStore & { data: Map<string, string> }
  redis: RemoteKvStore & { data: Map<string, string> }
} {
  const data = new Map<string, string>()
  const rdata = new Map<string, string>()
  return {
    db: {
      data,
      async get(key) { return data.get(key) ?? null },
      async put(key, value) { log.push('db'); data.set(key, value) },
    },
    redis: {
      data: rdata,
      async get(key) { return rdata.get(key) ?? null },
      async put(key, value, _ttlSec) { log.push('redis'); rdata.set(key, value) },
    },
  }
}

test('RESILIENT ORDER: kvRefresh commits the DATABASE before the Redis tier', async () => {
  __resetKvCache()
  const log: string[] = []
  const { db, redis } = orderRecordingStores(log)
  bindKvStore(db)
  bindRedisStore(redis)
  await kvRefresh('order-1', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'v' })
  assert.deepEqual(log, ['db', 'redis'], `DB must commit first, got ${log.join(' → ')}`)
  assert.equal(db.data.size, 1)
  assert.equal(redis.data.size, 1)
  __resetKvCache()
})

test('RESILIENT ORDER: cold kvServe also lands DB-first, then Redis', async () => {
  __resetKvCache()
  const log: string[] = []
  const { db, redis } = orderRecordingStores(log)
  bindKvStore(db)
  bindRedisStore(redis)
  const { value } = await kvServe('order-2', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'cold' })
  assert.equal(value, 'cold')
  assert.deepEqual(log, ['db', 'redis'], `cold path must be DB-first too, got ${log.join(' → ')}`)
  __resetKvCache()
})

test('RESILIENCE: a broken Redis tier never blocks the refresh — DB still commits', async () => {
  __resetKvCache()
  const log: string[] = []
  const stores = orderRecordingStores(log)
  bindKvStore(stores.db)
  const deadRedis: RemoteKvStore = {
    async get() { throw new Error('ECONNREFUSED') },
    async put() { throw new Error('ECONNREFUSED') },
  }
  bindRedisStore(deadRedis)
  const value = await kvRefresh('order-3', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'hard' })
  assert.equal(value, 'hard', 'caller gets its answer even with Redis down')
  assert.deepEqual(log, ['db'], 'the database write still happened')
  assert.equal(stores.db.data.size, 1, 'source of truth holds the snapshot')
  __resetKvCache()
})

test('RESILIENCE: a broken DB tier never blocks the refresh — Redis still lands', async () => {
  __resetKvCache()
  const log: string[] = []
  const stores = orderRecordingStores(log)
  const deadDb: KvStore = {
    async get() { throw new Error('disk on fire') },
    async put() { throw new Error('disk on fire') },
  }
  bindKvStore(deadDb)
  bindRedisStore(stores.redis)
  const value = await kvRefresh('order-4', { ttlMs: 60_000, redisTtlSec: 900, fetcher: async () => 'soft' })
  assert.equal(value, 'soft')
  assert.deepEqual(log, ['redis'], 'the cache write still happened')
  assert.equal(stores.redis.data.size, 1)
  __resetKvCache()
})
