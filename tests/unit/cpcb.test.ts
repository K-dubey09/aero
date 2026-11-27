import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseCpcbFeed, pollutantKeyFromId, normalizeConcentration, parseLastUpdateIst,
  officialAqiFromRecords, cityAverageAqi, feedCityName, pickNearestStation,
  prettyStationLabel, beyondCpcbIndex,
  type CpcbRecord,
} from '../../src/lib/cpcb'
import { officialToReading } from '../../src/lib/air-station'

const rec = (p: Partial<CpcbRecord>): CpcbRecord => ({
  state: 'Uttar Pradesh', city: 'Ghaziabad',
  station: 'Indirapuram - Ghaziabad - UPPCB',
  lastUpdateRaw: '27-11-2026 09:00',
  pollutantId: 'PM2.5', avg: 0, min: null, max: null,
  ...p,
})

test('pollutant id mapping covers the CAAQMS set', () => {
  assert.equal(pollutantKeyFromId('PM2.5'), 'pm25')
  assert.equal(pollutantKeyFromId('pm10'), 'pm10')
  assert.equal(pollutantKeyFromId('NO2'), 'no2')
  assert.equal(pollutantKeyFromId('SO2'), 'so2')
  assert.equal(pollutantKeyFromId('CO'), 'co')
  assert.equal(pollutantKeyFromId('OZONE'), 'o3')
  assert.equal(pollutantKeyFromId('NH3'), 'nh3')
  assert.equal(pollutantKeyFromId('UNKNOWN'), null)
})

test('CO unit normalization: µg/m³ above 60 converts to mg/m³', () => {
  assert.equal(normalizeConcentration('co', 1830), 1.83) // µg/m³ → mg/m³
  assert.equal(normalizeConcentration('co', 1.8), 1.8)   // already mg/m³
  assert.equal(normalizeConcentration('pm25', 1830), 1830) // PM never converted
})

test('feed last_update parses as IST and converts to ISO', () => {
  const iso = parseLastUpdateIst('27-11-2026 09:00')
  assert.ok(iso)
  assert.equal(new Date(iso!).toISOString(), '2026-11-27T03:30:00.000Z') // 09:00 IST = 03:30 UTC
  assert.equal(parseLastUpdateIst('garbage'), null)
})

test('feed parser tolerates NA/empty rows and reports totals', () => {
  const feed = parseCpcbFeed({
    total: 3,
    records: [
      { city: 'Ghaziabad', station: 'A', pollutant_id: 'PM2.5', pollutant_avg: '178', last_update: '27-11-2026 09:00' },
      { city: 'Ghaziabad', station: 'A', pollutant_id: 'PM2.5', pollutant_avg: 'NA', last_update: '' },
      { city: 'Ghaziabad', station: 'A', pollutant_id: 'PM2.5' },
    ],
  })
  assert.equal(feed.records.length, 1)
  assert.equal(feed.records[0].avg, 178)
  assert.equal(feed.truncated, true)
  assert.equal(feed.total, 3)
})

test('official NAQI: PM2.5 178 µg/m³ → 345 (CPCB breakpoints, linear interpolation)', () => {
  const official = officialAqiFromRecords([rec({ pollutantId: 'PM2.5', avg: 178 })], {
    station: 'Indirapuram, Ghaziabad', stationKm: 3.4, city: 'Ghaziabad', state: 'Uttar Pradesh',
  })
  assert.ok(official)
  // 120–250 µg/m³ maps to 300–400: 300 + 100*(178-120)/130 = 344.6 → 345
  assert.equal(official.aqi, 345)
  assert.equal(official.category.label, 'Very Poor')
  assert.equal(official.dominant, 'PM2.5')
  assert.equal(official.stationKm, 3.4)
  assert.equal(official.scale, 'CPCB NAQI (India) — capped at 500')
})

test('official NAQI is capped at 500 on the Indian scale', () => {
  const official = officialAqiFromRecords([rec({ pollutantId: 'PM2.5', avg: 900 })], {
    station: 'X', stationKm: null, city: 'Delhi', state: 'Delhi',
  })
  assert.ok(official)
  assert.equal(official.aqi, 500) // never above — the India cap
})

test('overall NAQI = max of sub-indices across pollutants', () => {
  const official = officialAqiFromRecords([
    rec({ pollutantId: 'PM2.5', avg: 100 }),   // sub ≈ 268
    rec({ pollutantId: 'NO2', avg: 50 }),      // sub = 69
    rec({ pollutantId: 'OZONE', avg: 60 }),    // sub = 68
  ], { station: 'X', stationKm: null, city: 'Delhi', state: 'Delhi' })
  assert.ok(official)
  assert.equal(official.dominant, 'PM2.5')
  assert.equal(official.aqi, official.pollutants.find((p) => p.key === 'pm25')!.subIndex)
})

test('CO avg in µg/m³ from the feed is normalized before sub-index math', () => {
  const official = officialAqiFromRecords([rec({ pollutantId: 'CO', avg: 1830 })], {
    station: 'X', stationKm: null, city: 'Delhi', state: 'Delhi',
  })
  assert.ok(official)
  // 1.83 mg/m³ → 50 + 50*(1.83-1.0)/1.0 = 91.5 → 92
  assert.equal(official.pollutants[0].subIndex, 92)
})

test('city average aggregates per-station official values', () => {
  const rows: CpcbRecord[] = [
    rec({ station: 'A - Ghaziabad', pollutantId: 'PM2.5', avg: 180 }),
    rec({ station: 'A - Ghaziabad', pollutantId: 'PM10', avg: 260 }),
    rec({ station: 'B - Ghaziabad', pollutantId: 'PM2.5', avg: 200 }),
  ]
  const avg = cityAverageAqi(rows, 'Ghaziabad', 'Uttar Pradesh')
  assert.ok(avg)
  assert.equal(avg.stationCount, 2)
  assert.match(avg.station, /City average of 2 CPCB monitors/)
  assert.equal(avg.dominant, 'PM2.5')
})

test('feed city name mapping folds Delhi sub-cities into the feed city', () => {
  assert.equal(feedCityName('delhi', 'Delhi (central)'), 'Delhi')
  assert.equal(feedCityName('delhi-rohini', 'Rohini'), 'Delhi')
  assert.equal(feedCityName('ghaziabad', 'Ghaziabad'), 'Ghaziabad')
})

test('nearest monitor wins only inside the 25 km airshed', () => {
  const stations = [
    { label: 'Indirapuram', lat: 28.6459, lon: 77.3720 },
    { label: 'Loni', lat: 28.7335, lon: 77.2865 },
  ]
  // Crossing Republik ≈ 28.6299, 77.4100 → Indirapuram ~4 km
  const near = pickNearestStation(stations, 28.6299, 77.4100)
  assert.ok(near)
  assert.equal(near.label, 'Indirapuram')
  assert.ok(near.km < 6)

  const far = pickNearestStation(stations, 19.0760, 72.8777, 25) // Mumbai
  assert.equal(far, null)
})

test('pretty station label keeps the locality, adds the city when missing', () => {
  assert.equal(prettyStationLabel('Indirapuram - Ghaziabad - UPPCB', 'Ghaziabad'), 'Indirapuram, Ghaziabad')
  assert.equal(prettyStationLabel('Sector-125 - UPSMC', 'Noida'), 'Sector-125, Noida')
})

test('official snapshot maps onto the StationReading contract the dashboard merges', () => {
  const official = officialAqiFromRecords([
    rec({ pollutantId: 'PM2.5', avg: 178 }),
    rec({ pollutantId: 'CO', avg: 1830 }),
  ], { station: 'Indirapuram, Ghaziabad', stationKm: 3.4, city: 'Ghaziabad', state: 'Uttar Pradesh' })
  assert.ok(official)
  const reading = officialToReading(official)
  assert.equal(reading.aqi, 345)
  assert.equal(reading.stationName, 'Indirapuram, Ghaziabad')
  assert.match(reading.attribution, /CPCB CAAQMS/)
  assert.match(reading.attribution, /3\.4 km/)
  assert.equal(reading.dominant?.key, 'pm25')
  assert.equal(reading.pollutants.pm25, 178)
  assert.equal(reading.pollutants.co, 1.8) // µg/m³ normalized to mg/m³ (1 dp display)
  assert.equal(reading.subIndices.pm25, 345)
  assert.equal(reading.beyondIndex, false)
  assert.ok(reading.observedAt)
})

test('beyondCpcbIndex flags raw readings past the official 0-500 range', () => {
  assert.equal(beyondCpcbIndex({ pm25: 520 }), true)
  assert.equal(beyondCpcbIndex({ pm25: 480, pm10: 700 }), false)
  assert.equal(beyondCpcbIndex({ co: 65 }), true)
})

/* ------------------------------------------------------------ paged accumulation */

import { accumulatePageRecords } from '../../src/lib/cpcb'

test('accumulatePageRecords walks pages and reports truncation', () => {
  const page1 = [rec({ pollutantId: 'PM2.5', avg: 150 }), rec({ pollutantId: 'PM10', avg: 200 })]
  const page2 = [rec({ pollutantId: 'NO2', avg: 40 }), rec({ pollutantId: 'OZONE', avg: 30 })]
  const feed = accumulatePageRecords([page1, page2], 7)
  assert.equal(feed.records.length, 4)
  assert.equal(feed.total, 7)
  assert.equal(feed.truncated, true) // 4 < 7 reported total
})

test('accumulatePageRecords de-duplicates station+pollutant rows keeping the newest', () => {
  const page1 = [rec({ pollutantId: 'PM2.5', avg: 90, lastUpdateRaw: '27-11-2026 08:00' })]
  const page2 = [rec({ pollutantId: 'PM2.5', avg: 120, lastUpdateRaw: '27-11-2026 09:00' })]
  const feed = accumulatePageRecords([page1, page2], null)
  assert.equal(feed.records.length, 1)
  assert.equal(feed.records[0].avg, 120) // the 09:00 row wins
  assert.equal(feed.truncated, false)
})

test('accumulatePageRecords with zero pages yields an empty feed', () => {
  const feed = accumulatePageRecords([], null)
  assert.equal(feed.records.length, 0)
})
