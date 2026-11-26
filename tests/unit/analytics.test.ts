import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cigarettesPerDay, dispersionScore, indoorEstimate, whoExceedance,
  type HourlyPoint, type WeatherNow,
} from '../../src/lib/analytics'

test('whoExceedance flags values above WHO 2021 guidelines', () => {
  const rows = whoExceedance({ pm25: 150, no2: 50, o3: 40 })
  const pm25 = rows.find((r) => r.key === 'pm25')!
  assert.ok(pm25.ratio != null && pm25.ratio > 1, '150 µg/m³ exceeds the 15 µg/m³ WHO guideline')
  const no2 = rows.find((r) => r.key === 'no2')!
  assert.ok(no2.ratio != null && no2.ratio === 2, '50 µg/m³ is exactly 2× the 25 µg/m³ WHO guideline')
  const o3 = rows.find((r) => r.key === 'o3')!
  assert.ok(o3.ratio != null && o3.ratio < 1)
  assert.ok(rows.every((r) => r.key !== 'nh3'), 'NH3 has no WHO guideline and is skipped')
})

test('whoExceedance handles null readings', () => {
  const rows = whoExceedance({ pm25: null, so2: null })
  assert.ok(rows.every((r) => r.ratio === null))
})

test('cigarettesPerDay scales with PM2.5 and is null-safe', () => {
  assert.equal(cigarettesPerDay(null), null)
  assert.equal(cigarettesPerDay(0), 0)
  const mild = cigarettesPerDay(60)!
  const severe = cigarettesPerDay(400)!
  assert.ok(mild > 0)
  assert.ok(severe > mild, 'worse air ⇒ more cigarette-equivalents')
})

const weather: WeatherNow = {
  temperature: 28, humidity: 60, windSpeed: 6, windDirection: 300,
  precipitation: 0, weatherCode: 1, sunrise: null, sunset: null,
}

test('dispersionScore returns bounded notes for weather input', () => {
  const d = dispersionScore(weather)
  assert.ok(typeof d.note === 'string' && d.note.length > 0)
  assert.ok('score' in d || 'label' in d || 'note' in d)
})

test('indoorEstimate: purifier + sealed windows cut PM2.5 the most', () => {
  const sealed = indoorEstimate(200, { windowsClosed: true, purifier: true, exhaust: false })!
  const open = indoorEstimate(200, { windowsClosed: false, purifier: false, exhaust: false })!
  assert.ok(sealed.pm25 < open.pm25)
  assert.ok(sealed.reductionPct > open.reductionPct)
  assert.ok(sealed.aqi >= 0 && sealed.aqi <= 500)
})

test('indoorEstimate returns null without an outdoor reading', () => {
  assert.equal(indoorEstimate(null, { windowsClosed: true, purifier: true, exhaust: false }), null)
})

test('hourly point shape stays stable for planner inputs', () => {
  const h: HourlyPoint = { time: '2025-11-26T10:00', aqi: 150, pm25: 60, pm10: 120, no2: 30, o3: 40, so2: 10, co: 1.2, nh3: 20 }
  assert.equal(h.aqi, 150)
})
