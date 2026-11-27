import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  beyondCpcbIndex, normalizeCo, parseWaqi, stationEnabled,
} from '../../src/lib/air-station'
import { subIndex } from '../../src/lib/aqi'

// ---------------------------------------------------------------- CO units

test('normalizeCo treats sub-60 values as mg/m³ (CPCB unit) and passes them through', () => {
  assert.equal(normalizeCo(2.58), 2.58)
  assert.equal(normalizeCo(0.4), 0.4)
  assert.equal(normalizeCo(60), 60)
})

test('normalizeCo converts µg/m³-scale values to mg/m³', () => {
  assert.equal(normalizeCo(2579), 2.579)
  assert.equal(normalizeCo(1200), 1.2)
})

test('normalizeCo rejects junk', () => {
  assert.equal(normalizeCo(null), null)
  assert.equal(normalizeCo(undefined), null)
  assert.equal(normalizeCo(-3), null)
  assert.equal(normalizeCo(Number.NaN), null)
})

// ---------------------------------------------------------------- beyond index

test('beyondCpcbIndex fires only past the official CPCB top breakpoints', () => {
  assert.equal(beyondCpcbIndex({ pm25: 500 }), false) // exactly at cap
  assert.equal(beyondCpcbIndex({ pm25: 680 }), true)  // aqi.in-style extrapolation territory
  assert.equal(beyondCpcbIndex({ pm10: 850 }), true)
  assert.equal(beyondCpcbIndex({ pm25: 180, pm10: 210, no2: 40 }), false)
  assert.equal(beyondCpcbIndex({}), false)
})

// ---------------------------------------------------------------- WAQI parsing

const WAQI_FIXTURE = {
  status: 'ok' as const,
  data: {
    aqi: 412, // US-EPA based — must be ignored (we recompute with CPCB)
    time: { iso: '2026-11-27T04:30:00+05:30', v: 1795734600 },
    station: { name: 'Crossing Republik, Ghaziabad - UPPCB' },
    attributions: [{ name: 'Uttar Pradesh Pollution Control Board' }, { name: 'aqicn.org' }],
    iaqi: { pm25: { v: 305 }, pm10: { v: 412 }, no2: { v: 44 }, so2: { v: 18 }, o3: { v: 32 }, co: { v: 1.8 } },
  },
}

test('WAQI parse recomputes CPCB AQI from raw concentrations (US-EPA aqi ignored)', () => {
  const r = parseWaqi(WAQI_FIXTURE, 28.6667, 77.4467)
  assert.ok(r, 'fixture should parse')
  // CPCB PM2.5 305 µg/m³ sits in the 250-500 band → 400 + 100*(305-250)/250 = 422
  assert.equal(subIndex('pm25', 305), 422)
  assert.equal(r!.aqi, 422)
  assert.equal(r!.dominant?.key, 'pm25')
  assert.equal(r!.category.label, 'Severe')
  assert.equal(r!.stationName, 'Crossing Republik, Ghaziabad - UPPCB')
  assert.ok(r!.attribution.includes('Uttar Pradesh Pollution Control Board'))
  assert.equal(r!.beyondIndex, false) // 305 < 500 cap
})

test('WAQI parse flags beyond-index readings and caps the index at 500', () => {
  const extreme = {
    ...WAQI_FIXTURE,
    data: { ...WAQI_FIXTURE.data, iaqi: { ...WAQI_FIXTURE.data.iaqi, pm25: { v: 560 } } },
  }
  const r = parseWaqi(extreme, 28.6667, 77.4467)
  assert.ok(r)
  assert.equal(r!.aqi, 500) // CPCB engine caps at 500
  assert.equal(r!.beyondIndex, true) // raw PM2.5 560 > 500 cap
  assert.equal(r!.category.label, 'Severe')
})

test('WAQI parse rejects feeds without particulate readings', () => {
  const empty = {
    status: 'ok' as const,
    data: { aqi: 50, iaqi: { o3: { v: 40 } } },
  }
  assert.equal(parseWaqi(empty, 28.6, 77.2), null)
})

test('WAQI parse rejects stations impossibly far from the requested point', () => {
  const r = parseWaqi(
    { ...WAQI_FIXTURE, data: { ...WAQI_FIXTURE.data, city: { name: 'Somewhere else', geo: [19.07, 72.87] } } },
    28.6667, 77.4467,
  )
  assert.equal(r, null) // Mumbai coords vs Ghaziabad request → reject
})

test('stationEnabled mirrors the configured token env', () => {
  const prev = process.env.WAQI_API_KEY
  process.env.WAQI_API_KEY = 'token-1'
  assert.equal(stationEnabled(), true)
  delete process.env.WAQI_API_KEY
  assert.equal(stationEnabled(), false)
  if (prev != null) process.env.WAQI_API_KEY = prev
})
