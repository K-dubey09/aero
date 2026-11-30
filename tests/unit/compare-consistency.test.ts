import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { istClock, rankFor } from '../../src/lib/aqi'

// ------------------------------------------------------------------ helpers

const ROOT = join(import.meta.dirname, '..', '..')

// The exact production snapshot reported by a user on 2026-11-29 ~17:00 IST:
// a pinpoint at Crossings Republik (Ghaziabad) read AQI 314 on the dashboard
// while the compare page showed "#30 of 67 — 314" with Mumbai #1 at 288 — an
// impossible combination. Root cause: the UI derived the rank by finding the
// nearest city's id inside the list (Ghaziabad sat at position 30), then
// printed the user's fresh pinpoint value next to it.
const REPORTED_SNAPSHOT = [
  { name: 'Mumbai', aqi: 288 },
  { name: 'Agra', aqi: 253 },
  { name: 'Kanpur', aqi: 253 },
  { name: 'Lucknow', aqi: 251 },
  { name: 'Bhiwadi', aqi: 219 },
  { name: 'Ghaziabad', aqi: 163 },
  { name: 'Hapur', aqi: 163 },
  { name: 'Meerut', aqi: 163 },
  { name: 'Guwahati', aqi: 79 },
]

// ------------------------------------------------------------------ rankFor

test('rankFor: a reading above every city in the snapshot ranks #1 (the reported regression)', () => {
  assert.equal(rankFor(314, REPORTED_SNAPSHOT), 1)
})

test('rankFor: ties share the better rank (competition ranking, CPCB-table style)', () => {
  assert.equal(rankFor(288, REPORTED_SNAPSHOT), 1) // equal to the dirtiest → both #1
  assert.equal(rankFor(253, REPORTED_SNAPSHOT), 2) // Agra + Kanpur share #2
  assert.equal(rankFor(251, REPORTED_SNAPSHOT), 4) // Lucknow follows the two tied cities
  assert.equal(rankFor(163, REPORTED_SNAPSHOT), 6) // Ghaziabad + Hapur + Meerut share #6
})

test('rankFor: a reading between rows slots purely by value', () => {
  assert.equal(rankFor(260, REPORTED_SNAPSHOT), 2) // dirtier than Agra/Kanpur, cleaner than Mumbai
  assert.equal(rankFor(200, REPORTED_SNAPSHOT), 6) // five rows above: 288, 253, 253, 251, 219
  assert.equal(rankFor(120, REPORTED_SNAPSHOT), 9) // eight rows above (all but Guwahati)
})

test('rankFor: null/undefined rows never outrank a value; a null reading has no rank', () => {
  const withGaps = [{ aqi: null }, { aqi: 120 }, { aqi: undefined }, { aqi: 90 }]
  assert.equal(rankFor(50, withGaps), 3) // 120 and 90 outrank 50; nulls/undefined skipped
  assert.equal(rankFor(120, withGaps), 1) // nothing strictly above 120
  assert.equal(rankFor(90, withGaps), 2) // only 120 above
  assert.equal(rankFor(null, withGaps), null)
  assert.equal(rankFor(undefined, REPORTED_SNAPSHOT), null)
})

test('rankFor: an empty snapshot puts any real reading at #1', () => {
  assert.equal(rankFor(150, []), 1)
})

test('rankFor: NaN is treated like a missing reading', () => {
  assert.equal(rankFor(Number.NaN, REPORTED_SNAPSHOT), null)
  assert.equal(rankFor(314, [{ aqi: Number.NaN }, { aqi: 100 }]), 1)
})

// -------------------------------------------------- source-level guards

test('compare view must rank by VALUE (rankFor), never by id-matching the list', () => {
  const src = readFileSync(join(ROOT, 'src', 'components', 'airq', 'compare-view.tsx'), 'utf8')
  assert.ok(src.includes('rankFor('), 'compare-view must use the shared rankFor() rule')
  assert.ok(!src.includes('findIndex'), 'compare-view must not derive rank via findIndex on the list')
  assert.ok(!src.includes('live CPCB AQI'), 'compare-view must not imply every row is a live monitor')
})

test('compare view shows NO rank while the snapshot rows are still loading (no false "#1 of undefined")', () => {
  // Observed live on a cold serverless during the v4.8.1 audit: the loading
  // fallback ranked the reading against an empty list — rankFor(x, []) is 1 —
  // and the card rendered "#1 of undefined", a false air-quality claim that
  // was purely a loading artefact.
  const src = readFileSync(join(ROOT, 'src', 'components', 'airq', 'compare-view.tsx'), 'utf8')
  assert.ok(!src.includes('rankFor(myAqi, rows ?? [])'), 'the loading fallback must not rank against an empty list')
  assert.match(src, /rows \? rankFor\(myAqi, rows\) : null/, 'fallback rank requires snapshot rows to exist')
  assert.ok(src.includes('rows?.length ?? CITIES.length'), 'the "#N of M" total must never render the string "undefined"')
})

test('compare route computes the rank server-side from the dashboard read path', () => {
  const src = readFileSync(join(ROOT, 'src', 'app', 'api', 'compare', 'route.ts'), 'utf8')
  assert.ok(src.includes('rankFor('), '/api/compare must compute the rank with rankFor()')
  assert.ok(src.includes('getAirQuality'), '/api/compare must read the user AQI through the dashboard cache path')
  assert.ok(src.includes('satisfies CompareSnapshot'), '/api/compare must return the atomic snapshot shape')
})

// ------------------------------------------------------------------ istClock

test('istClock converts UTC feed instants to IST (not a blind UTC slice)', () => {
  // 10:30 UTC = 16:00 IST — a naive slice would have printed "10:30"
  assert.equal(istClock('2026-11-29T10:30:00Z'), '16:00')
})

test('istClock passes local wall-clock model hours through unchanged', () => {
  assert.equal(istClock('2026-11-29T16:00'), '16:00')
})

test('istClock: null and garbage inputs yield null (callers keep their fallback)', () => {
  assert.equal(istClock(null), null)
  assert.equal(istClock(undefined), null)
  assert.equal(istClock('garbage'), null)
})

// -------------------------------------------------- cross-surface single read path

test('every answering surface reads the SAME backend read path (single source of truth)', () => {
  const agent = readFileSync(join(ROOT, 'src', 'lib', 'agent', 'snapshot.ts'), 'utf8')
  const telegram = readFileSync(join(ROOT, 'src', 'lib', 'telegram', 'snapshot.ts'), 'utf8')
  const route = readFileSync(join(ROOT, 'src', 'app', 'api', 'compare', 'route.ts'), 'utf8')
  assert.ok(agent.includes('getAirQuality'), 'agent snapshot must read through data-store.getAirQuality')
  assert.ok(telegram.includes('getAirQuality'), 'telegram snapshot must read through data-store.getAirQuality')
  assert.ok(route.includes('getAirQuality'), '/api/compare must read the user reading through data-store.getAirQuality')
})

test('no answering surface talks to the upstream air API directly', () => {
  for (const f of [
    'src/lib/agent/snapshot.ts',
    'src/lib/telegram/snapshot.ts',
    'src/app/api/compare/route.ts',
    'src/app/api/air-quality/route.ts',
  ]) {
    const src = readFileSync(join(ROOT, f), 'utf8')
    assert.ok(!src.includes('air-quality-api.open-meteo.com'), `${f} must never call the upstream air API directly — all reads flow through the data-store`)
  }
})

test('the insights view renders the dashboard payload, not a parallel fetch', () => {
  const insights = readFileSync(join(ROOT, 'src', 'components', 'airq', 'insights-view.tsx'), 'utf8')
  assert.ok(!insights.includes("fetch('/api/air-quality"), 'insights-view must derive from the dashboard payload, not re-fetch air data')
  assert.match(insights, /data\.aqi != null \? String\(data\.aqi\) : '–'/, 'the Now-AQI stat must show an explicit dash in the no-data state, never the string "null"')
})

// -------------------------------------------------- v4.10 consistency locks

test('parseUserPoint: a missing userLat/userLon NEVER becomes (0,0)', async () => {
  // The v4.10 live audit caught /api/compare inventing a phantom user at
  // (0,0) when the params were absent — Number(null) === 0 — producing a
  // bogus "you: rank 2 of total 1, cityId mumbai" block and a cached fake
  // place. Presence must be checked BEFORE numeric coercion.
  const { parseUserPoint } = await import('../../src/lib/parse-user-point')
  assert.equal(parseUserPoint(null, null), null, 'missing params → no user point')
  assert.equal(parseUserPoint('', ''), null, 'blank params → no user point')
  assert.equal(parseUserPoint('  ', '0'), null, 'whitespace params → no user point')
  assert.equal(parseUserPoint('28.6', null), null, 'half-specified → no user point')
  assert.equal(parseUserPoint('abc', '77'), null, 'non-numeric → no user point')
  assert.equal(parseUserPoint('999', '77'), null, 'out-of-range lat → no user point')
  assert.equal(parseUserPoint('10', '999'), null, 'out-of-range lon → no user point')
  assert.deepEqual(parseUserPoint('28.6139', '77.209'), { lat: 28.6139, lon: 77.209 })
  assert.deepEqual(parseUserPoint('0', '0'), { lat: 0, lon: 0 }, 'EXPLICIT zeros stay valid — only absent params are rejected')
})

test('compare route guards user params through parseUserPoint (no Number(null) coercion)', () => {
  const src = readFileSync(join(ROOT, 'src', 'app', 'api', 'compare', 'route.ts'), 'utf8')
  assert.ok(src.includes('parseUserPoint('), 'the route must parse user coords through the tested parser')
  assert.ok(!src.includes("Number(sp.get('userLat'))"), 'Number(null) coercion must never return to the route')
})

test('compare model rows use the SAME CPCB-windowed methodology as the dashboard', () => {
  // 2026-11-30 live divergence: dashboard PM2.5 = 24 h windowed average
  // (152.2 → AQI 325) while the compare grid read raw `current` (211.9 →
  // AQI 371) for the same coordinate and hour. Both surfaces must compute
  // through cpcbWindowed with the same minimum-data rules.
  const cmp = readFileSync(join(ROOT, 'src', 'lib', 'air-data', 'compare.ts'), 'utf8')
  assert.ok(cmp.includes('cpcbWindowed'), 'compare rows must apply the official CPCB windows')
  assert.ok(cmp.includes('CPCB_MIN_24H') && cmp.includes('CPCB_MIN_8H'), 'minimum-data rules must match the dashboard')
  const snap = readFileSync(join(ROOT, 'src', 'lib', 'air-data', 'snapshot.ts'), 'utf8')
  assert.ok(snap.includes('cpcbWindowed'), 'dashboard still windowed (guard against future removal)')
})
