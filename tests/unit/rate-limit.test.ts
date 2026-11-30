import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rateLimit, clientIp, subjectKey } from '../../src/lib/rate-limit'

test('allows up to the limit, then blocks with retry-after', () => {
  const cfg = { limit: 3, windowMs: 60_000 }
  const key = `t1:${Math.random()}`
  assert.equal(rateLimit(key, cfg).ok, true)
  assert.equal(rateLimit(key, cfg).ok, true)
  const third = rateLimit(key, cfg)
  assert.equal(third.ok, true)
  assert.equal(third.remaining, 0)
  const fourth = rateLimit(key, cfg)
  assert.equal(fourth.ok, false)
  assert.equal(fourth.remaining, 0)
  assert.ok(fourth.retryAfterSec >= 1 && fourth.retryAfterSec <= 60)
})

test('window slides — old hits expire and access resumes', async () => {
  const cfg = { limit: 2, windowMs: 120 }
  const key = `t2:${Math.random()}`
  assert.equal(rateLimit(key, cfg).ok, true)
  assert.equal(rateLimit(key, cfg).ok, true)
  assert.equal(rateLimit(key, cfg).ok, false)
  await new Promise((r) => setTimeout(r, 140))
  assert.equal(rateLimit(key, cfg).ok, true)
})

test('different keys never share a budget', () => {
  const cfg = { limit: 1, windowMs: 60_000 }
  const base = `t3:${Math.random()}`
  assert.equal(rateLimit(`${base}:a`, cfg).ok, true)
  assert.equal(rateLimit(`${base}:a`, cfg).ok, false)
  assert.equal(rateLimit(`${base}:b`, cfg).ok, true)
})

test('clientIp prefers x-forwarded-for first hop', () => {
  const req = new Request('https://x.test', {
    headers: { 'x-forwarded-for': '203.0.113.9, 70.41.3.2', 'x-real-ip': '198.51.100.7' },
  })
  assert.equal(clientIp(req), '203.0.113.9')
  const noXff = new Request('https://x.test', { headers: { 'x-real-ip': '198.51.100.7' } })
  assert.equal(clientIp(noXff), '198.51.100.7')
  const none = new Request('https://x.test')
  assert.equal(clientIp(none), 'anon')
})

test('subjectKey scopes by account id when signed in, else by IP', () => {
  const req = new Request('https://x.test', { headers: { 'x-forwarded-for': '9.9.9.9' } })
  const signed = subjectKey(req, 'user-42', 'chat')
  const guest = subjectKey(req, null, 'chat')
  assert.ok(signed.startsWith('chat:u:user-42'))
  assert.ok(guest.startsWith('chat:ip:9.9.9.9'))
  assert.notEqual(signed, guest)
})

/* ---------------------------------------------- shared-window order (v1.0.0) */

test('the shared limiter prefers Redis when configured — the DB window is only the fallback', async () => {
  const { rateLimitGlobal, setSharedWindowStore } = await import('../../src/lib/rate-limit')
  const { __resetRedisForTests } = await import('../../src/lib/redis')
  __resetRedisForTests()
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis-mock.test'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token'
  const calls: Array<{ url: string; body: unknown }> = []
  let dbHits = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (url: string | URL, init?: { body?: string }) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null })
    return new Response(JSON.stringify([{ result: 1 }, { result: 1 }]), { status: 200 })
  }) as typeof fetch
  try {
    setSharedWindowStore({ hit: async () => { dbHits += 1; return { count: 1 } } })
    const res = await rateLimitGlobal(`order:${Math.random()}`, { limit: 5, windowMs: 60_000 })
    assert.equal(res.ok, true)
    assert.equal(calls.length, 1, 'one Redis pipeline call')
    assert.ok(calls[0].url.includes('/pipeline'))
    assert.equal(dbHits, 0, 'the DB window must NOT be hit when Redis answers')
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.UPSTASH_REDIS_REST_TOKEN
    setSharedWindowStore(null as unknown as Parameters<typeof setSharedWindowStore>[0])
  }
})

test('with Redis unreachable the shared DB window takes over (fail-soft order preserved)', async () => {
  const { rateLimitGlobal, setSharedWindowStore } = await import('../../src/lib/rate-limit')
  const { __resetRedisForTests } = await import('../../src/lib/redis')
  __resetRedisForTests()
  let dbHits = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    return new Response('error', { status: 503 })
  }) as typeof fetch
  try {
    setSharedWindowStore({ hit: async () => { dbHits += 1; return { count: 1 } } })
    const res = await rateLimitGlobal(`fallback:${Math.random()}`, { limit: 5, windowMs: 60_000 })
    assert.equal(res.ok, true)
    assert.equal(dbHits, 1, 'the DB window answers when Redis fails')
  } finally {
    globalThis.fetch = originalFetch
    setSharedWindowStore(null as unknown as Parameters<typeof setSharedWindowStore>[0])
  }
})
