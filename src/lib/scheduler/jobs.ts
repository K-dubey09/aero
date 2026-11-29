/**
 * @module scheduler/jobs
 * The job catalogue and its state machine: JOB_DEFS (id, cadence, IST
 * windows, calendar gates, period keys), per-job JSON state persisted in the
 * Setting table (read/writeJobState) and the pure due-decision jobDue —
 * calendar gate → IST window → per-period idempotency → cooldown. Pure parts
 * are exported for unit tests.
 */

import { db } from '../db'
import { isoWeekKey } from '../weekly-digest'
import { istParts, inWindows, PEAK_WINDOWS, SUNDAY_DIGEST_MINUTE, type IstParts, type Window } from './clock'

/* ------------------------------------------------------------ job catalogue */

export interface JobDef {
  id: string
  title: string
  /** minimum ms between starts (claim-then-run makes this reliable) */
  minIntervalMs: number
  /** IST minute-of-day windows the job may START inside (undefined = always) */
  windows?: Window[]
  /** extra calendar gate over the IST parts (e.g. Sunday only) */
  calendar?: (ist: IstParts) => boolean
  /** idempotency key for calendar jobs (weekly digest → "digest:2026-W48") */
  periodKey?: (ist: IstParts) => string
}

export const JOB_DEFS: JobDef[] = [
  {
    id: 'aqi-refresh',
    title: 'Backend AQI heartbeat (places + city slice + member locations + alerts)',
    minIntervalMs: 12 * 60_000, // the 10-15 min freshness policy
  },
  {
    id: 'ai-briefings',
    title: 'Pre-peak AI briefing warm (worst cities + alertable members)',
    minIntervalMs: 150 * 60_000, // ≥2.5 h between warm-ups, inside peak windows only
    windows: PEAK_WINDOWS,
  },
  {
    id: 'ai-verdicts',
    title: 'Compare-page AI verdict warm (top polluted cities)',
    minIntervalMs: 150 * 60_000,
    windows: PEAK_WINDOWS,
  },
  {
    id: 'weekly-digest',
    title: 'Per-member Sunday weekly exposure digest',
    minIntervalMs: 0,
    calendar: (ist) => ist.weekday === 0 && ist.minuteOfDay >= SUNDAY_DIGEST_MINUTE,
    periodKey: () => `digest:${isoWeekKey(new Date())}`,
  },
  {
    id: 'telegram-alerts',
    title: 'Telegram bot chats — threshold + predictive alerts + Sunday digest',
    minIntervalMs: 55 * 60_000, // hourly pass over opted-in chats
  },
]

export function jobDefById(id: string): JobDef | undefined {
  return JOB_DEFS.find((j) => j.id === id)
}

/* ------------------------------------------------------------ job state */

export interface JobState {
  lastRunAt: string | null
  lastOkAt: string | null
  lastError: string | null
  lastTookMs: number | null
  runs: number
  /** idempotency marker for calendar jobs (e.g. "digest:2026-W48") */
  lastPeriodKey: string | null
}

const STATE_PREFIX = 'sched:job:'

function freshState(): JobState {
  return { lastRunAt: null, lastOkAt: null, lastError: null, lastTookMs: null, runs: 0, lastPeriodKey: null }
}

export async function readJobState(id: string): Promise<JobState> {
  try {
    const row = await db.setting.findUnique({ where: { key: STATE_PREFIX + id } })
    if (!row) return freshState()
    return { ...freshState(), ...(JSON.parse(row.value) as Partial<JobState>) }
  } catch {
    return freshState()
  }
}

export async function writeJobState(id: string, state: JobState): Promise<void> {
  const value = JSON.stringify(state)
  await db.setting.upsert({
    where: { key: STATE_PREFIX + id },
    create: { key: STATE_PREFIX + id, value },
    update: { value },
  })
}

/**
 * Due decision — pure, unit-tested. A job fires when its calendar allows,
 * it is inside its IST window, its period has not already been served and
 * its cooldown has elapsed.
 */
export function jobDue(
  def: JobDef,
  state: JobState | null,
  now: number,
): { due: boolean; reason: string; periodKey?: string } {
  const ist = istParts(now)

  if (def.calendar && !def.calendar(ist)) return { due: false, reason: 'calendar-not-met' }

  if (def.windows && !inWindows(ist.minuteOfDay, def.windows)) {
    return { due: false, reason: 'outside-ist-window' }
  }

  const periodKey = def.periodKey?.(ist)
  if (periodKey && state?.lastPeriodKey === periodKey) {
    return { due: false, reason: 'already-done-this-period', periodKey }
  }

  if (state?.lastRunAt) {
    const last = Date.parse(state.lastRunAt)
    if (Number.isFinite(last) && now - last < def.minIntervalMs) {
      const waitMin = Math.max(1, Math.ceil((def.minIntervalMs - (now - last)) / 60_000))
      return { due: false, reason: `cooldown (${waitMin} min left)`, periodKey }
    }
  }

  return { due: true, reason: 'due', periodKey }
}
