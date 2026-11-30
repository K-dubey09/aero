import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readUserCache, writeUserCache, invalidateUserCache, USER_CACHE_TTL_SECONDS } from '../../src/lib/user-cache'
import { __resetRedisForTests } from '../../src/lib/redis'

/**
 * The user-data contract, verified end to end with a fake Redis:
 *
 *   - the DATABASE is the source of truth; reads never mutate anything
 *   - plain reads hit Redis first (long TTL), fall through to the DB loader
 *     on a miss, and repopulate the cache
 *   - HARD refresh bypasses Redis even while its TTL is still running: the
 *     DB answers and the fresh rows are written back into Redis
 *   - a mutation writes DB (caller) + Redis together via writeUserCache
 *   - every failure is fail-soft: the loader result always wins
 */

interface FakeRedisState {
  data: Map<string, string>
  failGets: boolean
  failSets: boolean
}

function withFakeRedis(fn: (state: FakeRedisState) => Promise<void>): Promise<void> {
  const state: FakeRedisState = { data: new Map(), failGets: false, failSets: false }
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '[]')) as unknown[][]
    const replies: Array<{ result?: unknown; error?: string }> = []
    for (const cmd of body) {
      const [op, key, value, ex, ttl] = cmd as [string, string, string?, string?, number?]
      if (op === 'GET') {
        if (state.failGets) { replies.push({ error: 'simulated outage' }); continue }
        const v = state.data.get(key)
        replies.push({ result: v === undefined ? null : v })
      } else if (op === 'SET') {
        if (state.failSets) { replies.push({ error: 'simulated outage' }); continue }
        state.data.set(key, String(value))
        if (ex === 'EX' && ttl) state.data.set(`ttl:${key}`, String(ttl))
        replies.push({ result: 'OK' })
      } else if (op === 'DEL') {
        state.data.delete(key)
        replies.push({ result: 1 })
      } else {
        replies.push({ result: null })
      }
    }
    return new Response(JSON.stringify(replies), { status: 200 })
  }) as typeof fetch
  process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token'
  __resetRedisForTests()
  return fn(state).finally(() => {
    globalThis.fetch = original
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.UPSTASH_REDIS_REST_TOKEN
    __resetRedisForTests()
  })
}

test('the user cache TTL is the LONG window (24 h) — distinct from air data', () => {
  assert.equal(USER_CACHE_TTL_SECONDS, 86_400)
})

test('a fresh read hits Redis and never touches the loader (DB untouched)', async () => {
  await withFakeRedis(async (state) => {
    // seed the cache the way a previous read/write would have
    await writeUserCache('u1', 'family', [{ id: 'm1', name: 'CIPHERTEXT' }])
    assert.equal(state.data.size > 0, true)
    let loaderRuns = 0
    const read = await readUserCache<Array<{ id: string }>>('u1', 'family', () => {
      loaderRuns++
      return Promise.resolve([{ id: 'from-db' }])
    })
    assert.equal(loaderRuns, 0, 'the DB loader must not run on a cache hit')
    assert.equal(read.source, 'redis')
    assert.deepEqual(read.value, [{ id: 'm1', name: 'CIPHERTEXT' }])
  })
})

test('a cache miss runs the DB loader and repopulates Redis with the long TTL', async () => {
  await withFakeRedis(async (state) => {
    let loaderRuns = 0
    const read = await readUserCache('u1', 'locations', () => {
      loaderRuns++
      return Promise.resolve([{ id: 'p1' }])
    })
    assert.equal(loaderRuns, 1)
    assert.equal(read.source, 'db')
    const key = [...state.data.keys()].find((k) => k.includes('aero:u:u1:locations'))
    assert.ok(key, 'the cache key follows the aero:u:<uid>:<kind> convention')
    assert.equal(state.data.get(`ttl:${key}`), '86400')
  })
})

test('HARD refresh bypasses the cached copy even with TTL left, reads the DB, then rewrites Redis', async () => {
  await withFakeRedis(async (state) => {
    await writeUserCache('u1', 'family', [{ stale: true }])
    let loaderRuns = 0
    const read = await readUserCache<Array<{ fresh: boolean }>>('u1', 'family', () => {
      loaderRuns++
      return Promise.resolve([{ fresh: true }])
    }, { hard: true })
    assert.equal(loaderRuns, 1, 'hard refresh must re-read the database')
    assert.equal(read.source, 'db-hard')
    assert.deepEqual(read.value, [{ fresh: true }])
    const key = [...state.data.keys()].find((k) => k.includes('aero:u:u1:family'))!
    assert.deepEqual(JSON.parse(state.data.get(key) ?? 'null'), [{ fresh: true }], 'Redis is repopulated with the fresh rows')
  })
})

test('a user mutation writes through: DB (caller) then Redis via writeUserCache', async () => {
  await withFakeRedis(async (state) => {
    await writeUserCache('u1', 'family', [{ id: 'm2' }])
    const key = [...state.data.keys()].find((k) => k.includes('aero:u:u1:family'))!
    assert.deepEqual(JSON.parse(state.data.get(key) ?? 'null'), [{ id: 'm2' }])
    // and the very next plain read serves the new rows from Redis
    const read = await readUserCache<Array<{ id: string }>>('u1', 'family', () => Promise.resolve([{ id: 'stale-db' }]))
    assert.equal(read.source, 'redis')
    assert.deepEqual(read.value, [{ id: 'm2' }])
  })
})

test('invalidateUserCache drops the copy so the next read returns to the DB', async () => {
  await withFakeRedis(async (state) => {
    await writeUserCache('u1', 'family', [{ old: true }])
    await invalidateUserCache('u1', 'family')
    assert.equal(state.data.has('aero:u:u1:family'), false, 'the exact cache key is gone')
    let loaderRuns = 0
    const read = await readUserCache('u1', 'family', () => {
      loaderRuns++
      return Promise.resolve([{ from: 'db' }])
    })
    assert.equal(loaderRuns, 1)
    assert.equal(read.source, 'db')
  })
})

test('a Redis outage degrades to a plain DB read — never an error', async () => {
  await withFakeRedis(async (state) => {
    state.failGets = true
    state.failSets = true
    let loaderRuns = 0
    const read = await readUserCache('u1', 'family', () => {
      loaderRuns++
      return Promise.resolve([{ from: 'db' }])
    })
    assert.equal(loaderRuns, 1)
    assert.equal(read.source, 'db')
    assert.deepEqual(read.value, [{ from: 'db' }])
    // writes also fail soft
    await writeUserCache('u1', 'family', [{ x: 1 }])
    await invalidateUserCache('u1', 'family')
  })
})

test('a corrupted cached payload falls through to the DB loader', async () => {
  await withFakeRedis(async (state) => {
    // seed a value that is not valid JSON
    await writeUserCache('u1', 'family', [{ ok: 1 }])
    const key = [...state.data.keys()].find((k) => k.includes('aero:u:u1:family'))
    state.data.set(key!, '{broken json')
    let loaderRuns = 0
    const read = await readUserCache('u1', 'family', () => {
      loaderRuns++
      return Promise.resolve([{ recovered: true }])
    })
    assert.equal(loaderRuns, 1)
    assert.equal(read.source, 'db')
    assert.deepEqual(read.value, [{ recovered: true }])
  })
})
