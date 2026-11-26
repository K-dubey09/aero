import { test } from 'node:test'
import assert from 'node:assert/strict'
import { predictCrossing, predictiveAlertText, shouldAlert } from '../../src/lib/alerts'
import type { HourlyPoint } from '../../src/lib/analytics'

function hours(aqis: number[], startHour = 10): HourlyPoint[] {
  return aqis.map((aqi, i) => ({
    time: `2026-11-29T${String(startHour + i).padStart(2, '0')}:00`,
    aqi,
    pm25: null,
    pm10: null,
    no2: null,
    o3: null,
    so2: null,
    co: null,
    nh3: null,
  }))
}

test('predictCrossing finds the first forecast hour above the limit', () => {
  const hourly = hours([150, 160, 175, 210, 260, 240])
  const c = predictCrossing(hourly, 0, 200, 6)
  assert.ok(c, 'a crossing must be detected')
  assert.equal(c!.hoursAhead, 3) // index 3 is 210
  assert.equal(c!.aqi, 210)
  assert.match(c!.time, /T13:00/)
})

test('predictCrossing respects the horizon', () => {
  // crossing exactly at the horizon edge (hour 6) is still inside the window
  const edge = hours([150, 150, 150, 150, 150, 150, 210])
  const atEdge = predictCrossing(edge, 0, 200, 6)
  assert.ok(atEdge, 'a crossing at hour 6 is within the horizon')
  assert.equal(atEdge!.hoursAhead, 6)
  // crossing beyond the horizon (hour 7) is ignored
  const beyond = hours([150, 150, 150, 150, 150, 150, 150, 210])
  assert.equal(predictCrossing(beyond, 0, 200, 6), null, 'crossing beyond the horizon is ignored')
})

test('predictCrossing stays quiet when the limit is already crossed', () => {
  const hourly = hours([180, 190, 210, 230])
  assert.equal(predictCrossing(hourly, 0, 200, 6, 240), null, 'current aqi above limit → threshold alert handles it')
})

test('predictCrossing is null-safe on malformed series', () => {
  assert.equal(predictCrossing(undefined, 0, 200), null)
  assert.equal(predictCrossing([], 0, 200), null)
  assert.equal(predictCrossing(hours([10, 20]), 0, Number.NaN), null)
})

test('predictiveAlertText phrases the early warning', () => {
  const t = predictiveAlertText('Aarav', { hoursAhead: 2, aqi: 210, time: '2026-11-29T12:00' }, 200, 'Raj Nagar')
  assert.match(t.title, /Aarav: AQI 210 will cross your 200 limit in ~2 hours at Raj Nagar/)
  assert.match(t.body, /worsen|indoors|masks/i)
  const one = predictiveAlertText('Aarav', { hoursAhead: 1, aqi: 201, time: '' }, 200, null)
  assert.match(one.title, /in ~1 hour/)
})

test('predictive alerts obey the same anti-spam ledger semantics', () => {
  // the runtime layer writes kind='predictive' rows; the pure rule must hold
  const now = 1_000_000_000
  assert.equal(shouldAlert(210, 200, null, now), true)
})
