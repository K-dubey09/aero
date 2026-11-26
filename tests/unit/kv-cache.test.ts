import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isFresh,
  isStaleUsable,
  isValidEnvelope,
  memoryStore,
  kvServe,
  kvRefresh,
  hotKeyList,
  bindKvStore,
  __resetKvCache,
  type KvStore,
} from '../../src/lib/kv-cache'

function fakeDbStore(): KvStore & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    async get(key) {
      return data.get(key) ?? null
    },
    async put(key, value) {
      data.set(key, value)
    },
  }
}

test('isFresh / isStaleUsable honour the windows', () => {
  const now = 10_000_000
  assert.equal(isFresh(now - 5_000, 10_000, now), true)
  assert.equal(isFresh(now - 15_000, 10_000, now), false)
  assert.equal(isStaleUsable(now - 15_000, 30_000, now), true)
  assert.equal(isStaleUsable(now - 31_000, 30_000, now), false)
})

test('isValidEnvelope rejects malformed entries', () => {
  assert.equal(isValidEnvelope({ v: 1, at: 2 }), true)
  assert.equal(isValidEnvelope({ v: 1 }), false)
  assert.equal(isValidEnvelope({ at: 2 }), false)
  assert.equal(isValidEnvelope(null), false)
  assert.equal(isValidEnvelope('x'), false)
})

test('memoryStore keeps entries and evicts the oldest beyond max', async () => {
  const store = memoryStore(2)
  await store.put('a', '1')
  await new Promise((r) => setTimeout(r, 5))
  await store.put('b', '2')
  await new Promise((r) => setTimeout(r, 5))
  await store.put('c', '3')
  assert.equal(await store.get('a'), null) // oldest evicted
  assert.equal(await store.get('c'), '3')
  assert.equal(store.size(), 2)
})

test('kvServe serves fresh values without calling the fetcher', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  bindKvStore(db)
  let calls = 0
  await kvServe('k1', { ttlMs: 60_000, fetcher: () => { calls++; return Promise.resolve('v1') } })
  assert.equal(calls, 1)
  const { value, meta } = await kvServe('k1', { ttlMs: 60_000, fetcher: () => { calls++; return Promise.resolve('v2') } })
  assert.equal(value, 'v1')
  assert.equal(meta.state, 'hit')
  assert.equal(calls, 1) // fresh copy — upstream untouched
})

test('kvServe persists to the DB tier and survives a cold memory', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  bindKvStore(db)
  await kvServe('k2', { ttlMs: 60_000, fetcher: () => Promise.resolve({ aqi: 42 }) })
  assert.ok(db.data.has('k2'), 'value persisted to the second tier')

  // simulate a fresh process: memory empty, DB has the copy
  __resetKvCache()
  bindKvStore(db)
  const { value, meta } = await kvServe('k2', { ttlMs: 60_000, fetcher: () => Promise.reject(new Error('upstream')) })
  assert.deepEqual(value, { aqi: 42 })
  assert.equal(meta.state, 'hit')
})

test('kvServe serves stale and schedules a revalidation when the TTL expired', async () => {
  __resetKvCache()
  const db = fakeDbStore()
  bindKvStore(db)

  let fetchCount = 0
  const opts = {
    ttlMs: 100,
    staleMs: 60_000,
    fetcher: () => {
      fetchCount++
      return Promise.resolve(`fresh-${fetchCount}`)
    },
  }
  await kvServe('k3', opts)
  assert.equal(fetchCount, 1)

  // fake ageing: rewrite the DB entry as old
  const env = JSON.parse(db.data.get('k3')!) as { v: unknown; at: number }
  env.at = Date.now() - 1_000 // older than ttlMs=100, inside staleMs
  db.data.set('k3', JSON.stringify(env))
  __resetKvCache()
  bindKvStore(db)

  const scheduled: Array<() => Promise<unknown> | void> = []
  const { value, meta } = await kvServe('k3', { ...opts, schedule: (fn) => scheduled.push(fn) })
  assert.equal(value, 'fresh-1')
  assert.equal(meta.state, 'stale')
  assert.equal(meta.revalidating, true)

  // the revalidation runs after the response and replaces the value
  for (const fn of scheduled) await fn()
  assert.equal(fetchCount, 2)
  const again = await kvServe('k3', opts)
  assert.equal(again.value, 'fresh-2')
})

test('kvServe falls back to a cold fetch when nothing usable is cached', async () => {
  __resetKvCache()
  bindKvStore(fakeDbStore())
  const { value, meta } = await kvServe('k4', {
    ttlMs: 1_000,
    staleMs: 1_000,
    fetcher: () => Promise.resolve('cold'),
  })
  assert.equal(value, 'cold')
  assert.equal(meta.state, 'compute')
})

test('kvRefresh dedupes concurrent refreshes of the same key', async () => {
  __resetKvCache()
  bindKvStore(fakeDbStore())
  let calls = 0
  const opts = {
    ttlMs: 60_000,
    fetcher: () => new Promise<string>((resolve) => {
      calls++
      setTimeout(() => resolve(`r-${calls}`), 30)
    }),
  }
  const [a, b] = await Promise.all([kvRefresh('k5', opts), kvRefresh('k5', opts)])
  assert.equal(calls, 1, 'one fetch shared by both callers')
  assert.equal(a, 'r-1')
  assert.equal(b, 'r-1')
})

test('kvRefresh rejects when the upstream fails (caller decides policy)', async () => {
  __resetKvCache()
  bindKvStore(fakeDbStore())
  await assert.rejects(
    () => kvRefresh('k6', { ttlMs: 1_000, fetcher: () => Promise.reject(new Error('boom')) }),
    /boom/,
  )
})

test('hotKeyList tracks served keys oldest-first', async () => {
  __resetKvCache()
  bindKvStore(fakeDbStore())
  await kvServe('hot-b', { ttlMs: 60_000, fetcher: () => Promise.resolve(1) })
  await new Promise((r) => setTimeout(r, 5))
  await kvServe('hot-a', { ttlMs: 60_000, fetcher: () => Promise.resolve(2) })
  const keys = hotKeyList()
  assert.ok(keys.includes('hot-b'))
  assert.ok(keys.includes('hot-a'))
  assert.ok(keys.indexOf('hot-b') < keys.indexOf('hot-a'), 'older key first')
})
