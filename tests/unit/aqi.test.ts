import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CATEGORIES, CITIES, categoryFor, computeAqi, distanceKm, findCity, nearestCity, subIndex, textOnCategory,
} from '../../src/lib/aqi'

test('subIndex follows CPCB breakpoints (PM2.5 24h band 0-30 → 0-50)', () => {
  assert.equal(subIndex('pm25', 0), 0)
  assert.equal(subIndex('pm25', 30), 50)
  assert.equal(subIndex('pm25', 15), Math.round(50 * (15 / 30))) // ≈ 25
  assert.equal(subIndex('pm25', 61), 103) // first point of the 60-90 band (100→200)
})

test('subIndex interpolates inside its band', () => {
  // PM2.5 60 → 100 ; PM2.5 90 → 200 ⇒ 75 should be 150
  assert.equal(subIndex('pm25', 75), 150)
})

test('subIndex caps at 500 and rejects invalid input', () => {
  assert.equal(subIndex('pm25', 9999), 500)
  assert.equal(subIndex('pm25', null), null)
  assert.equal(subIndex('pm25', -5), null)
  assert.equal(subIndex('pm25', Number.NaN), null)
})

test('computeAqi picks the max sub-index as dominant', () => {
  const r = computeAqi({ pm25: 200, no2: 20, so2: 10 })
  assert.equal(r.dominant, 'pm25')
  assert.equal(r.aqi, r.subIndices.pm25)
  assert.ok((r.subIndices.no2 ?? 0) < r.aqi)
})

test('computeAqi with no data returns NULL aqi (missing data is never "Good")', () => {
  const r = computeAqi({})
  assert.equal(r.aqi, null, 'an empty reading set must be no-data, never AQI 0')
  assert.equal(r.dominant, null)
  assert.deepEqual(r.subIndices, {})
  // all-null readings behave identically
  const allNull = computeAqi({ pm25: null, pm10: null, no2: null, so2: null, co: null, o3: null, nh3: null })
  assert.equal(allNull.aqi, null)
  // one valid pollutant is still a real reading
  assert.equal(computeAqi({ pm25: 42 }).aqi, 70)
})

test('categoryFor covers the full CPCB scale', () => {
  assert.equal(categoryFor(0).label, 'Good')
  assert.equal(categoryFor(50).label, 'Good')
  assert.equal(categoryFor(51).label, 'Satisfactory')
  assert.equal(categoryFor(200).label, 'Moderate')
  assert.equal(categoryFor(201).label, 'Poor')
  assert.equal(categoryFor(305).label, 'Very Poor')
  assert.equal(categoryFor(500).label, 'Severe')
  assert.equal(categoryFor(800).label, 'Severe')
  for (const c of CATEGORIES) assert.ok(c.hex.startsWith('#'))
})

test('CITIES include NCR satellites and Delhi districts', () => {
  for (const id of ['ghaziabad', 'noida', 'greater-noida', 'gurugram', 'faridabad', 'delhi-east', 'delhi-dwarka']) {
    assert.ok(findCity(id), `${id} must exist in CITIES`)
  }
  const ids = new Set(CITIES.map((c) => c.id))
  assert.equal(ids.size, CITIES.length, 'city ids are unique')
})

test('nearestCity snaps city centres to themselves', () => {
  for (const id of ['ghaziabad', 'delhi', 'mumbai', 'bengaluru']) {
    const c = findCity(id)!
    const near = nearestCity(c.lat, c.lon)
    assert.equal(near.city.id, id)
    assert.ok(near.km < 1)
  }
})

test('Ghaziabad coordinates stay in Ghaziabad, not Delhi', () => {
  // Raj Nagar, Ghaziabad — ~23 km east of the Delhi centre point
  const near = nearestCity(28.6692, 77.4395)
  assert.equal(near.city.id, 'ghaziabad')
})

test('distanceKm is sane (Delhi↔Mumbai ≈ 1150-1450 km, symmetric, zero for same point)', () => {
  const d = distanceKm(28.6139, 77.209, 19.076, 72.8777)
  assert.ok(d > 1100 && d < 1450, `Delhi-Mumbai distance ${d} km`)
  assert.ok(Math.abs(d - distanceKm(19.076, 72.8777, 28.6139, 77.209)) < 0.001)
  assert.equal(distanceKm(10, 10, 10, 10), 0)
})

test('textOnCategory picks a WCAG-safe text color per category hex', () => {
  // light colors get near-black text, dark colors get white
  assert.equal(textOnCategory('#a3e635'), '#1c1917') // Satisfactory lime
  assert.equal(textOnCategory('#facc15'), '#1c1917') // Moderate yellow
  assert.equal(textOnCategory('#fb923c'), '#1c1917') // Poor orange
  assert.equal(textOnCategory('#22c55e'), '#1c1917') // Good green
  assert.equal(textOnCategory('#ef4444'), '#1c1917') // Very Poor red (luminance 0.41 → black wins)
  assert.equal(textOnCategory('#b91c1c'), '#ffffff') // Severe dark red
  assert.equal(textOnCategory('#9ca3af'), '#1c1917') // No-Data grey (luminance 0.64 → black)
  assert.equal(textOnCategory('garbage'), '#ffffff') // safe fallback
})
