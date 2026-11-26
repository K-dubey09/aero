import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  stableKey,
  readAiCache,
  writeAiCache,
  enqueueAiJob,
  type StorageLike,
} from '../../src/lib/ai-scheduler'

function fakeStore(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  }
}

test('stableKey: identical payloads (different key order) hash identically', () => {
  const a = stableKey([{ location: 'Delhi', aqi: 320, trend: 'worsening' }])
  const b = stableKey([{ trend: 'worsening', aqi: 320, location: 'Delhi' }])
  assert.equal(a, b)
})

test('stableKey: different payloads hash differently', () => {
  const a = stableKey([{ aqi: 320 }])
  const b = stableKey([{ aqi: 321 }])
  assert.notEqual(a, b)
})

test('stableKey: nested arrays and objects stay stable', () => {
  const a = stableKey([{ members: [{ name: 'Aarav', age: 8 }, { name: 'Dadi', age: 70 }], mode: 'health' }])
  const b = stableKey([{ mode: 'health', members: [{ age: 8, name: 'Aarav' }, { age: 70, name: 'Dadi' }] }])
  assert.equal(a, b)
})

test('ai cache: write then read within TTL', () => {
  const store = fakeStore()
  const now = 1_000_000
  writeAiCache(store, 'k1', { headline: 'hello' }, now)
  const hit = readAiCache<{ headline: string }>(store, 'k1', 20 * 60_000, now + 1000)
  assert.deepEqual(hit, { headline: 'hello' })
})

test('ai cache: expired entries return null', () => {
  const store = fakeStore()
  const now = 1_000_000
  writeAiCache(store, 'k1', { headline: 'hello' }, now)
  const hit = readAiCache(store, 'k1', 20 * 60_000, now + 21 * 60_000)
  assert.equal(hit, null)
})

test('ai cache: null store and corrupt payloads are safe', () => {
  const store = fakeStore()
  store.setItem('aero-ai:bad', '{not json')
  assert.equal(readAiCache(store, 'bad', 1000), null)
  assert.equal(readAiCache(null, 'x', 1000), null)
  // writing to a null store must not throw
  writeAiCache(null, 'x', 1)
})

test('enqueueAiJob: duplicate keys share one execution and its result', async () => {
  let runs = 0
  const job = () =>
    enqueueAiJob('dedupe-test', async () => {
      runs++
      await new Promise((r) => setTimeout(r, 30))
      return 42
    })
  const [r1, r2] = await Promise.all([job(), job()])
  assert.equal(r1, 42)
  assert.equal(r2, 42)
  assert.equal(runs, 1)
})

test('enqueueAiJob: distinct keys run serially with a stagger', async () => {
  const order: string[] = []
  const mk = (name: string) => () =>
    enqueueAiJob(`serial-${name}-${Math.random()}`, async () => {
      order.push(`${name}:start`)
      await new Promise((r) => setTimeout(r, 10))
      order.push(`${name}:end`)
    })
  await Promise.all([mk('a')(), mk('b')(), mk('c')()])
  // no overlap: every "end" precedes the next "start"
  for (let i = 0; i < order.length - 1; i += 2) {
    assert.match(order[i], /:start$/)
    assert.match(order[i + 1], /:end$/)
    assert.equal(order[i].split(':')[0], order[i + 1].split(':')[0])
  }
})

test('enqueueAiJob: errors propagate to every caller of the same key', async () => {
  const job = () =>
    enqueueAiJob('fail-test-' + Math.random(), async () => {
      throw new Error('boom')
    })
  const res = await Promise.allSettled([job(), job()])
  assert.equal(res[0].status, 'rejected')
  assert.equal(res[1].status, 'rejected')
})
