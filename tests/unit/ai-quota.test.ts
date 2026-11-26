import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseRetryDelayMs,
  isRegionBlockedError,
  planCooldown,
  acquireGeminiSlot,
  releaseGeminiSlot,
  reportGeminiFailure,
  reportGeminiSuccess,
  GeminiThrottledError,
  GeminiRegionBlockedError,
  quotaStats,
  __resetQuota,
} from '../../src/lib/ai-quota'

test('parseRetryDelayMs reads Google RetryInfo details', () => {
  const body = JSON.stringify({
    error: {
      code: 429,
      message: 'Resource exhausted',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '27s' }],
    },
  })
  assert.equal(parseRetryDelayMs(body), 27_000)
})

test('parseRetryDelayMs handles ms / m / h units and plain bodies', () => {
  const mk = (d: string) => JSON.stringify({ error: { details: [{ retryDelay: d }] } })
  assert.equal(parseRetryDelayMs(mk('1500ms')), 1500)
  assert.equal(parseRetryDelayMs(mk('2m')), 120_000)
  assert.equal(parseRetryDelayMs(mk('1h')), 3_600_000)
  assert.equal(parseRetryDelayMs('retryDelay: "12s"'), 12_000)
  assert.equal(parseRetryDelayMs('no hint here'), null)
  assert.equal(parseRetryDelayMs(''), null)
})

test('isRegionBlockedError matches the geo-block body only on 400', () => {
  const body = 'User location is not supported for the API use.'
  assert.equal(isRegionBlockedError(400, body), true)
  assert.equal(isRegionBlockedError(429, body), false)
  assert.equal(isRegionBlockedError(400, 'some other error'), false)
})

test('planCooldown honours the hint, adds jitter, and is capped', () => {
  const c1 = planCooldown(20_000, 0)
  assert.ok(c1 >= 20_000 && c1 <= 21_500, `unexpected ${c1}`)
  // absurd hint gets capped at 10 min
  const c2 = planCooldown(99 * 60_000, 0)
  assert.ok(c2 <= 10 * 60_000 + 1_500)
  // missing hint falls back to the default band
  const c3 = planCooldown(null, 0)
  assert.ok(c3 >= 45_000 && c3 <= 46_500)
})

test('acquire → throttled fail-fast → cleared by success', async () => {
  __resetQuota()
  // first acquire should pass immediately (no cooldown set)
  await acquireGeminiSlot()
  // a 429 puts the governor into cooldown
  reportGeminiFailure(429, JSON.stringify({ error: { details: [{ retryDelay: '30s' }] } }))
  await assert.rejects(() => acquireGeminiSlot(), GeminiThrottledError)
  releaseGeminiSlot()
  const stats = quotaStats()
  assert.ok(stats.cooldownSec > 0)
  assert.equal(stats.totalThrottled, 1)
  // a success clears the cooldown
  reportGeminiSuccess()
  assert.equal(quotaStats().cooldownSec, 0)
})

test('region block is sticky until the retry window passes', async () => {
  __resetQuota()
  reportGeminiFailure(400, '{"error":{"message":"User location is not supported for the API use."}}')
  await assert.rejects(() => acquireGeminiSlot(), GeminiRegionBlockedError)
  await assert.rejects(() => acquireGeminiSlot(), GeminiRegionBlockedError)
  assert.ok(quotaStats().regionBlockedSec > 0)
})

test('governor serialises bursts (gap between acquisitions)', async () => {
  __resetQuota()
  const t0 = Date.now()
  const p1 = acquireGeminiSlot()
  const p2 = acquireGeminiSlot()
  await p1
  await p2
  releaseGeminiSlot()
  releaseGeminiSlot()
  const elapsed = Date.now() - t0
  assert.ok(elapsed >= 2_000, `two acquisitions should respect the min gap, took ${elapsed}ms`)
})
