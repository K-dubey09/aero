import { test } from 'node:test'
import assert from 'node:assert/strict'
import { subtleTtlMs, aiTimeBucket } from '../../src/lib/ai-cache'
import { rateLimitGlobal, rateLimit, AI_LIMITS } from '../../src/lib/rate-limit'

test('subtleTtlMs is deterministic and inside the 2-3 h band', () => {
  const key = 'gemini:abcd:brief:delhi:8:stable:12345'
  const a = subtleTtlMs(key, 150 * 60_000, 30 * 60_000)
  const b = subtleTtlMs(key, 150 * 60_000, 30 * 60_000)
  assert.equal(a, b, 'same key → same expiry (cron and reads agree)')
  assert.ok(a >= 150 * 60_000 && a < 180 * 60_000, `TTL ${a} must sit in [2.5 h, 3 h)`)
  // different keys spread across the jitter window
  const values = Array.from({ length: 20 }, (_, i) => subtleTtlMs(`${key}:${i}`, 150 * 60_000, 30 * 60_000))
  assert.ok(new Set(values).size > 1, 'jitter must actually vary between keys')
})

test('aiTimeBucket spans the 3-hour AI refresh period', () => {
  const periodMs = 3 * 60 * 60_000
  const start = Math.floor(1_770_000_000_000 / periodMs) * periodMs // a bucket boundary
  const within = aiTimeBucket(start + 1_000)
  const later = aiTimeBucket(start + 60 * 60_000) // +1 h → same bucket
  const far = aiTimeBucket(start + 4 * 60 * 60_000) // +4 h → next bucket
  assert.equal(within, later)
  assert.notEqual(within, far)
})

test('rateLimitGlobal enforces the in-memory tier when Redis is not configured', async () => {
  const cfg = { limit: 3, windowMs: 60_000 }
  const subject = `test:global:${Math.random()}`
  for (let i = 0; i < 3; i++) {
    const r = await rateLimitGlobal(subject, cfg)
    assert.equal(r.ok, true, `request ${i + 1} allowed`)
    assert.equal(r.remaining, 2 - i)
  }
  const denied = await rateLimitGlobal(subject, cfg)
  assert.equal(denied.ok, false)
  assert.ok(denied.retryAfterSec >= 1 && denied.retryAfterSec <= 60)
})

test('rateLimit sliding window remains the fast first tier', () => {
  const subject = `test:sync:${Math.random()}`
  assert.equal(rateLimit(subject, AI_LIMITS.chat).ok, true)
})

test('AI budgets stayed loosened for real users', () => {
  assert.equal(AI_LIMITS.chat.limit >= 12, true)
  assert.equal(AI_LIMITS.briefing.limit >= 24, true)
  assert.equal(AI_LIMITS.insights.limit >= 30, true)
})
