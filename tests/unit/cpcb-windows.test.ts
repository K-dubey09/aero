import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpcbWindowed, computeAqi, CPCB_MIN_24H, CPCB_MIN_8H, type SeriesPoint } from '../../src/lib/aqi'

/** 24 h of constant PM2.5 at 100 µg/m³ (sub-index 150). */
function constantSeries(hours: number, pm25: number): SeriesPoint[] {
  return Array.from({ length: hours }, (_, i) => ({
    time: `2026-11-27T${String(i % 24).padStart(2, '0')}:00`,
    readings: { pm25, no2: null, o3: null },
  }))
}

test('CPCB windowed average equals the mean of the trailing 24 hours', () => {
  const series = constantSeries(24, 100)
  const win = cpcbWindowed(series, 23)
  assert.equal(win.readings.pm25, 100)
  assert.equal(win.coverage.pm25, 24)
  assert.equal(win.sufficient, true)
})

test('minimum data rule: fewer than 16 valid hours is flagged insufficient', () => {
  const series: SeriesPoint[] = constantSeries(24, 100).map((p, i) =>
    i < 10 ? p : { time: p.time, readings: { pm25: null } },
  )
  const win = cpcbWindowed(series, 23)
  assert.equal(win.coverage.pm25, 10)
  assert.equal(win.readings.pm25, 100) // still reports the average of available data
  assert.equal(win.sufficient, false) // caller must fall back to instantaneous
  assert.ok(CPCB_MIN_24H === 16)
})

test('spiky hour: windowed AQI dampens a single-hour surge (the accuracy fix)', () => {
  // 23 calm hours at 60 µg/m³ + one huge spike at 400 µg/m³ (now)
  const series: SeriesPoint[] = constantSeries(24, 60)
  series[23] = { time: '2026-11-27T23:00', readings: { pm25: 400, no2: null, o3: null } }
  const win = cpcbWindowed(series, 23)
  const winAqi = computeAqi(win.readings).aqi
  const instantAqi = computeAqi(series[23].readings).aqi
  assert.ok(winAqi != null, 'windowed readings produce an AQI')
  assert.ok(instantAqi != null, 'instant readings produce an AQI')
  // instantaneous reacts violently to the spike; the CPCB 24-hour window does not
  assert.ok(instantAqi > 400, 'instantaneous sub-index follows the spike')
  assert.ok(winAqi < instantAqi, `windowed (${winAqi}) must dampen the spike vs instantaneous (${instantAqi})`)
  // and matches the arithmetic mean sub-index of the window
  const expected = computeAqi({ pm25: (23 * 60 + 400) / 24 }).aqi
  assert.equal(winAqi, expected)
})

test('8-hour window for CO/O3 with its own minimum', () => {
  const series: SeriesPoint[] = Array.from({ length: 24 }, (_, i) => ({
    time: `2026-11-27T${String(i % 24).padStart(2, '0')}:00`,
    readings: { o3: 120, pm25: null },
  }))
  const win = cpcbWindowed(series, 23)
  assert.equal(win.readings.o3, 120)
  assert.equal(win.coverage.o3, 8) // only the trailing 8 hours are averaged
  assert.ok(CPCB_MIN_8H === 6)
})

test('window slides with endIndex', () => {
  const series: SeriesPoint[] = Array.from({ length: 40 }, (_, i) => ({
    time: `2026-11-27T${String(i % 24).padStart(2, '0')}:00`,
    readings: { pm25: i < 10 ? 30 : 90 },
  }))
  const early = cpcbWindowed(series, 5)
  const late = cpcbWindowed(series, 39)
  assert.equal(early.readings.pm25, 30)
  assert.equal(late.readings.pm25, 90)
})

test('null readings never poison the average', () => {
  const series: SeriesPoint[] = constantSeries(24, 80)
  series[5] = { time: series[5].time, readings: { pm25: null } }
  const win = cpcbWindowed(series, 23)
  assert.equal(win.readings.pm25, 80)
  assert.equal(win.coverage.pm25, 23)
})

test('overall AQI stays capped at 500 on the windowed path', () => {
  const series = constantSeries(24, 800)
  const win = cpcbWindowed(series, 23)
  assert.equal(computeAqi(win.readings).aqi, 500)
})
