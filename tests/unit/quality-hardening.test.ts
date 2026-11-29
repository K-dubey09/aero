/**
 * Tests for the helpers hardened during the v4.5 quality overhaul:
 *  - contribution(): the (key, value) tuple rewrite in analytics.ts
 *  - isAlertable(): the type-predicate guard in alerts.ts
 * These guard the exact code paths the strict lint pass refactored — if a
 * future edit reintroduces non-null assertions or breaks narrowing, these
 * catch the behavioural drift.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { contribution } from '../../src/lib/analytics'
import { isAlertable } from '../../src/lib/alerts'
import type { PollutantKey } from '../../src/lib/aqi'

/* ---------------- contribution(): tuple-based pollutant shares ------------- */

test('contribution ranks pollutants by sub-index and caps at 6 rows', () => {
  const rows = contribution({
    pm25: 180, // sub-index ~ high
    pm10: 120,
    no2: 40,
    so2: 10,
    co: null, // missing data — must be skipped, never NaN
    o3: 25,
    nh3: 5,
  })
  assert.ok(rows.length <= 6)
  assert.equal(rows[0].key, 'pm25') // dominant first
  const sorted = [...rows].every((r, i, a) => i === 0 || a[i - 1].subIndex >= r.subIndex)
  assert.ok(sorted, 'rows must be sorted by sub-index descending')
  for (const r of rows) {
    assert.ok(Number.isFinite(r.subIndex), `subIndex for ${r.key} must be finite`)
    assert.ok(r.share >= 0 && r.share <= 100, `share for ${r.key} must be a percentage`)
    assert.match(r.hex, /^#[0-9a-fA-F]{6}$/)
  }
})

test('contribution ignores null/absent pollutants instead of producing NaN', () => {
  const rows = contribution({ pm25: 60, co: null })
  assert.ok(!rows.some((r) => r.key === 'co'), 'null pollutant must not appear')
  assert.ok(rows.some((r) => r.key === 'pm25'))
  const totalShare = rows.reduce((s, r) => s + r.share, 0)
  assert.ok(totalShare > 0 && totalShare <= 100, `shares must sum to ≤100%, got ${totalShare}`)
})

test('contribution on an empty reading set returns [] without dividing by zero', () => {
  const rows = contribution({} as Partial<Record<PollutantKey, number | null>>)
  assert.deepEqual(rows, [])
})

test('contribution is deterministic for identical inputs', () => {
  const input = { pm25: 95, no2: 33, o3: 51 } as Partial<Record<PollutantKey, number | null>>
  const a = contribution(input)
  const b = contribution(input)
  assert.deepEqual(a.map((r) => [r.key, r.subIndex, r.share]), b.map((r) => [r.key, r.subIndex, r.share]))
})

/* ---------------- isAlertable(): predicate + field narrowing ---------------- */

test('isAlertable requires a finite threshold and both coordinates', () => {
  assert.equal(isAlertable({ alertThreshold: 150, locLat: 28.6, locLon: 77.4 }), true)
  assert.equal(isAlertable({ alertThreshold: null, locLat: 28.6, locLon: 77.4 }), false)
  assert.equal(isAlertable({ alertThreshold: 150, locLat: null, locLon: 77.4 }), false)
  assert.equal(isAlertable({ alertThreshold: 150, locLat: 28.6, locLon: null }), false)
  assert.equal(isAlertable({ alertThreshold: Number.NaN, locLat: 28.6, locLon: 77.4 }), false)
  assert.equal(isAlertable({}), false)
})

test('isAlertable narrows the type so no non-null assertions are needed downstream', () => {
  const members: Array<{ id: string; alertThreshold?: number | null; locLat?: number | null; locLon?: number | null }> = [
    { id: 'a', alertThreshold: 200, locLat: 28.61, locLon: 77.45 },
    { id: 'b' }, // unconfigured — filtered out
  ]
  const usable = members.filter((m) => isAlertable(m))
  assert.equal(usable.length, 1)
  // compile-time proof of the predicate: threshold/coords are plain numbers now
  const sum = usable.reduce((s, m) => s + m.alertThreshold + m.locLat + m.locLon, 0)
  assert.equal(sum, 200 + 28.61 + 77.45)
})
