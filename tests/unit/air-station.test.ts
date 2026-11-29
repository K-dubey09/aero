import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  beyondCpcbIndex, officialToReading, fetchNearestStation, type StationReading,
} from '../../src/lib/air-station'
import type { OfficialAqi, OfficialPollutant } from '../../src/lib/cpcb'

// ---------------------------------------------------------------- beyond index

test('beyondCpcbIndex fires only past the official CPCB top breakpoints', () => {
  assert.equal(beyondCpcbIndex({ pm25: 500 }), false) // exactly at cap
  assert.equal(beyondCpcbIndex({ pm25: 680 }), true)  // aqi.in-style extrapolation territory
  assert.equal(beyondCpcbIndex({ pm10: 850 }), true)
  assert.equal(beyondCpcbIndex({ pm25: 180, pm10: 210, no2: 40 }), false)
  assert.equal(beyondCpcbIndex({}), false)
})

// ------------------------------------------------------- official snapshot → reading

function officialFixture(overrides: Partial<OfficialAqi> = {}): OfficialAqi {
  const pollutants: OfficialPollutant[] = [
    { key: 'pm25', avg: 305, subIndex: 422, name: 'PM2.5' },
    { key: 'pm10', avg: 412, subIndex: 366, name: 'PM10' },
    { key: 'no2', avg: 44, subIndex: 57, name: 'NO2' },
  ]
  return {
    aqi: 422,
    category: { label: 'Severe', hex: '#7d2182' },
    dominantKey: 'pm25',
    dominant: 'PM2.5',
    station: 'Crossing Republik, Ghaziabad',
    stationKm: 2.1,
    city: 'Ghaziabad',
    state: 'Uttar Pradesh',
    stationCount: 1,
    updatedAt: '2026-11-27T04:30:00.000Z',
    fetchedAt: '2026-11-27T04:31:00.000Z',
    scale: 'CPCB NAQI (India) — capped at 500',
    pollutants,
    ...overrides,
  }
}

test('officialToReading maps an official snapshot onto the dashboard contract', () => {
  const r: StationReading = officialToReading(officialFixture())
  assert.equal(r.aqi, 422)
  assert.equal(r.category.label, 'Severe')
  assert.equal(r.dominant?.key, 'pm25')
  assert.equal(r.dominant?.name, 'PM2.5')
  assert.equal(r.pollutants.pm25, 305)
  assert.equal(r.pollutants.pm10, 412)
  assert.equal(r.pollutants.no2, 44)
  assert.equal(r.subIndices.pm25, 422)
  assert.equal(r.subIndices.no2, 57)
  assert.equal(r.stationName, 'Crossing Republik, Ghaziabad')
  assert.match(r.attribution, /CPCB CAAQMS/)
  assert.match(r.attribution, /2\.1 km/)
  assert.equal(r.observedAt, '2026-11-27T04:30:00.000Z')
  assert.equal(r.beyondIndex, false) // 305 µg/m³ sits inside the PM2.5 scale
})

test('officialToReading falls back to the uppercase pollutant key when no pretty name exists', () => {
  const r = officialToReading(officialFixture({ dominant: null }))
  assert.equal(r.dominant?.name, 'PM25')
})

test('officialToReading attribution drops the distance suffix for city averages', () => {
  const r = officialToReading(officialFixture({ stationKm: null, station: 'Ghaziabad — city average of 6 monitors' }))
  assert.equal(r.stationName, 'Ghaziabad — city average of 6 monitors')
  assert.ok(!r.attribution.includes('km'))
})

test('officialToReading flags beyond-index readings instead of extrapolating', () => {
  const r = officialToReading(officialFixture({
    aqi: 500,
    pollutants: [{ key: 'pm25', avg: 560, subIndex: 500, name: 'PM2.5' }],
  }))
  assert.equal(r.aqi, 500) // CPCB engine caps at 500
  assert.equal(r.beyondIndex, true) // raw PM2.5 560 µg/m³ is past the last breakpoint
  assert.equal(r.category.label, 'Severe')
})

test('officialToReading omits sub-indices the feed did not publish', () => {
  const r = officialToReading(officialFixture({
    pollutants: [{ key: 'pm25', avg: 178, subIndex: 345, name: 'PM2.5' }, { key: 'co', avg: 1.8, subIndex: null, name: 'CO' }],
  }))
  assert.equal(r.subIndices.pm25, 345)
  assert.ok(!('co' in r.subIndices))
  assert.equal(r.pollutants.co, 1.8)
})

// ------------------------------------------------------------------ fail-soft

test('fetchNearestStation fails soft — an unreachable feed yields null, never a throw', async () => {
  const prev = process.env.CPCB_FEED_BASE
  process.env.CPCB_FEED_BASE = 'http://127.0.0.1:1' // nothing listens here
  try {
    const r = await fetchNearestStation(28.6667, 77.4467)
    assert.equal(r, null)
  } finally {
    if (prev != null) process.env.CPCB_FEED_BASE = prev
    else delete process.env.CPCB_FEED_BASE
  }
})
