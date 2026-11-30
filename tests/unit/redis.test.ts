import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  redisConfigured,
  redisGet,
  redisSet,
  redisDel,
  redisPing,
  redisPipeline,
  redisStatus,
  __resetRedisForTests,
} from '../../src/lib/redis'

/**
 * The shared Upstash REST client under a fake global fetch. Every test runs
 * with pristine warn-state; env vars are set/restored per test.
 */

function setEnv(url = 'https://example.upstash.io', token = 'test-token'): void {
  process.env.UPSTASH_REDIS_REST_URL = url
  process.env.UPSTASH_REDIS_REST_TOKEN = token
}

function clearEnv(): void {
  delete process.env.UPSTASH_REDIS_REST_URL
  delete process.env.UPSTASH_REDIS_REST_TOKEN
}

interface RecordedRequest {
  url: string
  init: RequestInit
}

/** Installs a fake fetch that answers every pipeline call. */
function fakeFetch(handler: (req: RecordedRequest) => unknown | Promise<unknown>): {
  calls: RecordedRequest[]
  restore: () => void
} {
  const calls: RecordedRequest[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const req: RecordedRequest = { url: String(url), init: init ?? {} }
    calls.push(req)
    const body = await handler(req)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  return { calls, restore: () => { globalThis.fetch = original } }
}

test('redis client is disabled without env vars — every call is a no-op', async () => {
  __resetRedisForTests()
  clearEnv()
  const { calls, restore } = fakeFetch(() => [])
  try {
    assert.equal(redisConfigured(), false)
    assert.equal(await redisGet('k'), null)
    assert.equal(await redisSet('k', 'v', 60), false)
    assert.equal(await redisDel('k'), false)
    assert.equal(await redisPing(), false)
    assert.equal(await redisPipeline([['PING']]), null)
    assert.equal(calls.length, 0, 'no network call may happen while disabled')
    assert.equal(redisStatus().configured, false)
    assert.equal(redisStatus().ok, true, 'disabled ≠ broken — nothing failed')
  } finally {
    restore()
    clearEnv()
    __resetRedisForTests()
  }
})

test('redisGet returns the string result of a GET pipeline call', async () => {
  __resetRedisForTests()
  setEnv()
  const { calls, restore } = fakeFetch(() => [{ result: 'cached-payload' }])
  try {
    const v = await redisGet('aero:cache:data:aq')
    assert.equal(v, 'cached-payload')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://example.upstash.io/pipeline')
    const sent = JSON.parse(String(calls[0].init.body)) as unknown[][]
    assert.deepEqual(sent, [['GET', 'aero:cache:data:aq']])
    assert.equal(redisStatus().ok, true)
  } finally {
    restore()
    clearEnv()
    __resetRedisForTests()
  }
})

test('redisSet sends SET with EX when a ttl is given', async () => {
  __resetRedisForTests()
  setEnv()
  const { calls, restore } = fakeFetch(() => [{ result: 'OK' }])
  try {
    assert.equal(await redisSet('k', 'v', 900), true)
    const sent = JSON.parse(String(calls[0].init.body)) as unknown[][]
    assert.deepEqual(sent, [['SET', 'k', 'v', 'EX', 900]])
    assert.equal(await redisSet('k', 'v'), true)
    const sent2 = JSON.parse(String(calls[1].init.body)) as unknown[][]
    assert.deepEqual(sent2, [['SET', 'k', 'v']], 'no EX without ttl')
  } finally {
    restore()
    clearEnv()
    __resetRedisForTests()
  }
})

test('redisDel / redisPing map onto their commands', async () => {
  __resetRedisForTests()
  setEnv()
  let call = 0
  const { calls, restore } = fakeFetch(() => {
    call++
    return call === 1 ? [{ result: 1 }] : [{ result: 'PONG' }]
  })
  try {
    assert.equal(await redisDel('k'), true)
    assert.equal(await redisPing(), true)
    assert.equal(calls.length, 2)
  } finally {
    restore()
    clearEnv()
    __resetRedisForTests()
  }
})

test('an HTTP failure fails soft and flips the status to broken', async () => {
  __resetRedisForTests()
  setEnv()
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response('boom', { status: 500 })) as typeof fetch
  try {
    assert.equal(await redisGet('k'), null)
    const status = redisStatus()
    assert.equal(status.configured, true)
    assert.equal(status.ok, false)
    assert.ok(status.lastError, 'the failure reason is surfaced for diagnostics')
  } finally {
    globalThis.fetch = original
    clearEnv()
    __resetRedisForTests()
  }
})

test('a network error fails soft without throwing', async () => {
  __resetRedisForTests()
  setEnv()
  const original = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('ECONNREFUSED') }) as typeof fetch
  try {
    assert.equal(await redisGet('k'), null)
    assert.equal(await redisSet('k', 'v', 60), false)
    assert.equal(redisStatus().ok, false)
  } finally {
    globalThis.fetch = original
    clearEnv()
    __resetRedisForTests()
  }
})

test('a malformed pipeline response is treated as a failure, not a crash', async () => {
  __resetRedisForTests()
  setEnv()
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response('{"not":"an-array"}', { status: 200 })) as typeof fetch
  try {
    assert.equal(await redisPipeline([['PING']]), null)
    assert.equal(redisStatus().ok, false)
  } finally {
    globalThis.fetch = original
    clearEnv()
    __resetRedisForTests()
  }
})

test('recovery flips the status back to ok', async () => {
  __resetRedisForTests()
  setEnv()
  const original = globalThis.fetch
  let healthy = false
  globalThis.fetch = (async () => {
    if (!healthy) return new Response('down', { status: 503 })
    return new Response(JSON.stringify([{ result: 'PONG' }]), { status: 200 })
  }) as typeof fetch
  try {
    await redisPing()
    assert.equal(redisStatus().ok, false)
    healthy = true
    assert.equal(await redisPing(), true)
    assert.equal(redisStatus().ok, true)
    assert.equal(redisStatus().lastError, undefined)
  } finally {
    globalThis.fetch = original
    clearEnv()
    __resetRedisForTests()
  }
})
