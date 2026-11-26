import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cached, cacheStats, __clearCache } from '../../src/lib/ai-cache'

test('caches the value within the TTL and reports a hit', async () => {
  __clearCache()
  let calls = 0
  const fn = async () => {
    calls++
    return { n: calls }
  }
  const key = `c1:${Math.random()}`
  const first = await cached(key, { ttlMs: 60_000, fn })
  assert.equal(first.state, 'compute')
  assert.equal(first.value.n, 1)
  const second = await cached(key, { ttlMs: 60_000, fn })
  assert.equal(second.state, 'hit')
  assert.equal(second.value.n, 1) // cached copy, fn NOT re-run
  assert.equal(calls, 1)
})

test('recomputes after the TTL lapses', async () => {
  __clearCache()
  let calls = 0
  const fn = async () => ++calls
  const key = `c2:${Math.random()}`
  await cached(key, { ttlMs: 30, fn })
  await new Promise((r) => setTimeout(r, 40))
  const next = await cached(key, { ttlMs: 30, fn })
  assert.equal(next.state, 'compute')
  assert.equal(next.value, 2)
})

test('single-flight dedupes concurrent calls into one model call', async () => {
  __clearCache()
  let calls = 0
  const fn = async () => {
    calls++
    await new Promise((r) => setTimeout(r, 30))
    return 'answer'
  }
  const key = `c3:${Math.random()}`
  const [a, b, c] = await Promise.all([
    cached(key, { ttlMs: 60_000, fn }),
    cached(key, { ttlMs: 60_000, fn }),
    cached(key, { ttlMs: 60_000, fn }),
  ])
  assert.equal(calls, 1)
  assert.equal(a.value, 'answer')
  assert.equal(b.value, 'answer')
  assert.equal(c.value, 'answer')
})

test('stale-while-error: serves the last good copy when the provider fails', async () => {
  __clearCache()
  const key = `c4:${Math.random()}`
  const good = await cached(key, { ttlMs: 20, staleMs: 60_000, fn: async () => 'fresh answer' })
  assert.equal(good.state, 'compute')
  await new Promise((r) => setTimeout(r, 30)) // go stale
  const stale = await cached(key, {
    ttlMs: 20,
    staleMs: 60_000,
    fn: async () => {
      throw new Error('provider down')
    },
  })
  assert.equal(stale.state, 'stale')
  assert.equal(stale.value, 'fresh answer')
  await assert.rejects(
    cached(`c4-no-stale:${Math.random()}`, {
      ttlMs: 20,
      fn: async () => {
        throw new Error('provider down, nothing cached')
      },
    }),
  )
})

test('bounded store evicts oldest entries', async () => {
  __clearCache()
  for (let i = 0; i < 30; i++) {
    await cached(`evict:${i}`, { ttlMs: 60_000, max: 10, fn: async () => i })
  }
  assert.ok(cacheStats().entries <= 11) // max + one live write
  // earliest keys evicted, latest still cached
  const late = await cached('evict:29', { ttlMs: 60_000, max: 10, fn: async () => -1 })
  assert.equal(late.state, 'hit')
})
