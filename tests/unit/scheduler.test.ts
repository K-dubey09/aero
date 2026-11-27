/**
 * Built-in scheduler unit tests — the IST (UTC+05:30) clock, peak windows,
 * city-slice rotation and the job-due gating (cooldown + calendar +
 * per-period idempotency). All pure — no database involved.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  IST_OFFSET_MIN,
  istParts,
  istLabel,
  inWindows,
  citySlice,
  jobDue,
  PEAK_WINDOWS,
  JOB_DEFS,
  type JobDef,
  type JobState,
} from '../../src/lib/scheduler'

/** Known anchor: Sunday, 29 November 2026, 09:00 IST == 03:30 UTC. */
const SUNDAY_0900_IST = Date.parse('2026-11-29T03:30:00Z')
/** Saturday, 28 November 2026, 23:30 IST == 18:00 UTC (just before Sunday). */
const SATURDAY_2330_IST = Date.parse('2026-11-28T18:00:00Z')
/** Sunday, 29 November 2026, 08:59 IST — one minute before the digest window. */
const SUNDAY_0859_IST = Date.parse('2026-11-29T03:29:00Z')
/** Monday, 30 November 2026, 12:00 IST — dead centre between peak windows. */
const MONDAY_NOON_IST = Date.parse('2026-11-30T06:30:00Z')

test('IST_OFFSET_MIN is UTC+05:30', () => {
  assert.equal(IST_OFFSET_MIN, 330)
})

test('istParts converts a UTC epoch to Indian wall-clock parts', () => {
  const t = istParts(SUNDAY_0900_IST)
  assert.equal(t.hour, 9)
  assert.equal(t.minute, 0)
  assert.equal(t.weekday, 0) // Sunday
  assert.equal(t.minuteOfDay, 540)
  assert.equal(t.dateISO, '2026-11-29')
})

test('istParts rolls over midnight correctly (23:30 IST on Saturday)', () => {
  const t = istParts(SATURDAY_2330_IST)
  assert.equal(t.hour, 23)
  assert.equal(t.minute, 30)
  assert.equal(t.weekday, 6) // Saturday
  assert.equal(t.dateISO, '2026-11-28')
})

test('istParts keeps weekday aligned with the IST calendar, not UTC', () => {
  // 18:00 UTC on Sunday = 23:30 IST Sunday (same day)…
  assert.equal(istParts(Date.parse('2026-11-29T18:00:00Z')).weekday, 0)
  // …but 18:31 UTC on Sunday is already Monday in India.
  assert.equal(istParts(Date.parse('2026-11-29T18:31:00Z')).weekday, 1)
})

test('istLabel renders an IST timestamp', () => {
  assert.equal(istLabel(SUNDAY_0900_IST), '2026-11-29 09:00 IST')
})

test('inWindows honours inclusive start and exclusive end', () => {
  assert.equal(inWindows(330, PEAK_WINDOWS), true) // 05:30 inclusive
  assert.equal(inWindows(629, PEAK_WINDOWS), true) // last minute
  assert.equal(inWindows(630, PEAK_WINDOWS), false) // end exclusive
  assert.equal(inWindows(960, PEAK_WINDOWS), true) // 16:00 inclusive
  assert.equal(inWindows(1290, PEAK_WINDOWS), false)
  assert.equal(inWindows(720, PEAK_WINDOWS), false) // noon between windows
})

test('citySlice walks the whole network across consecutive runs', () => {
  const total = 70
  const count = 15
  const laps = Math.ceil(total / count)
  // runs before the wrap lap must be pairwise disjoint…
  const seenBeforeWrap = new Set<number>()
  for (let run = 0; run < laps - 1; run++) {
    const { picked } = citySlice(total, count, run)
    for (const idx of picked) {
      assert.ok(!seenBeforeWrap.has(idx), `city ${idx} refreshed twice before full coverage`)
      seenBeforeWrap.add(idx)
    }
  }
  // …the wrap lap may double-cover a few cities (harmless extra freshness)…
  const wrapPicked = citySlice(total, count, laps - 1).picked
  assert.ok(wrapPicked.some((i) => seenBeforeWrap.has(i)), 'wrap lap rotates back to the head')
  // …and every city is covered once per full cycle
  const all = new Set<number>()
  for (let run = 0; run < laps; run++) {
    for (const idx of citySlice(total, count, run).picked) all.add(idx)
  }
  assert.equal(all.size, total, 'every city covered after ceil(total/count) runs')
})

test('citySlice wraps around the end of the list', () => {
  // 70 cities, slice 15: run 4 starts at 60 → picks 60..69 then wraps to 0..4
  const { start, picked } = citySlice(70, 15, 4)
  assert.equal(start, 60)
  assert.deepEqual(picked, [60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 0, 1, 2, 3, 4])
})

test('citySlice is safe on degenerate inputs', () => {
  assert.deepEqual(citySlice(0, 10, 0).picked, [])
  assert.deepEqual(citySlice(70, 0, 0).picked, [])
})

function defWith(partial: Partial<JobDef>): JobDef {
  return { id: 'test-job', title: 'test', minIntervalMs: 0, ...partial }
}

function stateWith(partial: Partial<JobState>): JobState {
  return {
    lastRunAt: null,
    lastOkAt: null,
    lastError: null,
    lastTookMs: null,
    runs: 0,
    lastPeriodKey: null,
    ...partial,
  }
}

test('jobDue: a never-run job is due whenever its window allows', () => {
  const def = defWith({ windows: PEAK_WINDOWS })
  const verdict = jobDue(def, null, SUNDAY_0900_IST)
  assert.equal(verdict.due, true)
  assert.equal(verdict.reason, 'due')
})

test('jobDue: cooldown blocks inside minInterval and reports minutes left', () => {
  const def = defWith({ minIntervalMs: 12 * 60_000 })
  const state = stateWith({ lastRunAt: new Date(SUNDAY_0900_IST - 5 * 60_000).toISOString() })
  const verdict = jobDue(def, state, SUNDAY_0900_IST)
  assert.equal(verdict.due, false)
  assert.match(verdict.reason, /cooldown/)
})

test('jobDue: cooldown releases after the interval passes', () => {
  const def = defWith({ minIntervalMs: 12 * 60_000 })
  const state = stateWith({ lastRunAt: new Date(SUNDAY_0900_IST - 13 * 60_000).toISOString() })
  assert.equal(jobDue(def, state, SUNDAY_0900_IST).due, true)
})

test('jobDue: jobs outside their IST window are blocked even when cold', () => {
  const def = defWith({ windows: PEAK_WINDOWS })
  const verdict = jobDue(def, null, MONDAY_NOON_IST) // 12:00 IST — between peaks
  assert.equal(verdict.due, false)
  assert.equal(verdict.reason, 'outside-ist-window')
})

test('jobDue: the weekly digest calendar requires Sunday >= 09:00 IST', () => {
  const def = JOB_DEFS.find((j) => j.id === 'weekly-digest')!
  assert.equal(jobDue(def, null, SATURDAY_2330_IST).due, false, 'Saturday blocked')
  assert.equal(jobDue(def, null, SUNDAY_0859_IST).due, false, '08:59 IST too early')
  assert.equal(jobDue(def, null, SUNDAY_0900_IST).due, true, '09:00 IST Sunday fires')
})

test('jobDue: the weekly digest runs once per ISO week', () => {
  const def = JOB_DEFS.find((j) => j.id === 'weekly-digest')!
  const ist = istParts(SUNDAY_0900_IST)
  const key = def.periodKey!(ist)
  assert.match(key, /^digest:\d{4}-W\d{2}$/)
  const done = stateWith({ lastPeriodKey: key })
  const verdict = jobDue(def, done, SUNDAY_0900_IST)
  assert.equal(verdict.due, false)
  assert.equal(verdict.reason, 'already-done-this-period')
})

test('jobDue: a new ISO week re-arms the digest', () => {
  const def = JOB_DEFS.find((j) => j.id === 'weekly-digest')!
  const ist = istParts(SUNDAY_0900_IST)
  const oldKey = `digest:1999-W01`
  const state = stateWith({ lastPeriodKey: oldKey })
  assert.equal(jobDue(def, state, SUNDAY_0900_IST).due, true)
})

test('the built-in job catalogue is coherent', () => {
  const ids = JOB_DEFS.map((j) => j.id)
  assert.deepEqual(ids, ['aqi-refresh', 'ai-briefings', 'ai-verdicts', 'weekly-digest', 'telegram-alerts'])
  // the AQI heartbeat is the freshness policy: 10-15 min
  const heartbeat = JOB_DEFS.find((j) => j.id === 'aqi-refresh')!
  assert.ok(heartbeat.minIntervalMs >= 10 * 60_000 && heartbeat.minIntervalMs <= 15 * 60_000)
  // AI warming only inside the peak windows
  for (const id of ['ai-briefings', 'ai-verdicts']) {
    const job = JOB_DEFS.find((j) => j.id === id)!
    assert.ok(job.windows && job.windows.length === 2, `${id} must be peak-window gated`)
  }
})
