import { test } from 'node:test'
import assert from 'node:assert/strict'
import { weeklySummary, digestText, isoWeekKey, type DailyPoint } from '../../src/lib/weekly-digest'

function day(date: string, label: string, aqi: number, isPast = true): DailyPoint {
  return { date, label, aqi, max: aqi, category: '', hex: '', isPast }
}

const WEEK = [
  day('2026-11-23', 'Mon', 120),
  day('2026-11-24', 'Tue', 180),
  day('2026-11-25', 'Wed', 260),
  day('2026-11-26', 'Thu', 240),
  day('2026-11-27', 'Fri', 190),
  day('2026-11-28', 'Sat', 110),
  day('2026-11-29', 'Sun', 90),
]

test('weeklySummary aggregates the stored week deterministically', () => {
  const s = weeklySummary(WEEK, 200)
  assert.equal(s.days, 7)
  assert.equal(s.avgAqi, Math.round((120 + 180 + 260 + 240 + 190 + 110 + 90) / 7))
  assert.equal(s.worstDay?.label, 'Wed')
  assert.equal(s.worstDay?.aqi, 260)
  assert.equal(s.bestDay?.label, 'Sun')
  assert.equal(s.poorOrWorseDays, 2)
  assert.equal(s.daysAboveLimit, 2)
  assert.match(s.verdict, /Moderate|moderate/)
})

test('weeklySummary honours a personal threshold', () => {
  const s = weeklySummary(WEEK, 100)
  assert.equal(s.daysAboveLimit, 6, 'every day above AQI 100 except Sunday (90)')
})

test('weeklySummary handles empty/missing data', () => {
  const s = weeklySummary([], null)
  assert.equal(s.days, 0)
  const f = weeklySummary(WEEK.filter((d) => !d.isPast), null)
  assert.equal(f.days, 0, 'future forecast days are excluded')
})

test('digestText is grounded in the numbers', () => {
  const s = weeklySummary(WEEK, 200)
  const t = digestText('Meera', s, 'Ghaziabad', 200)
  assert.match(t.title, /Meera's week at Ghaziabad: avg AQI \d+/)
  assert.match(t.body, /Worst: Wed \(AQI 260\)/)
  assert.match(t.body, /2 day\(s\) crossed your 200 limit/)
})

test('isoWeekKey is stable and well-formed', () => {
  assert.match(isoWeekKey(new Date('2026-11-29T10:00:00Z')), /^2026-W\d{2}$/)
  assert.equal(isoWeekKey(new Date('2026-01-01T00:00:00Z')), isoWeekKey(new Date('2026-01-01T12:00:00Z')), 'same day → same week key')
})
