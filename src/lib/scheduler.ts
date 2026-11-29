/**
 * The built-in ops scheduler — every background job the deployment needs,
 * gated by IST (UTC+05:30) wall-clock windows and the calendar, so a single
 * dumb ping (an uptime monitor, a free cron bot, even a browser tab) at
 * /health or /api/cron/tick every few minutes is enough to run everything
 * exactly on time. No GitHub Actions minutes, no paid schedulers.
 *
 * How the clock works: jobs are defined against INDIAN time while servers
 * run in UTC (istParts converts epochs to IST; windows are IST minutes-of-day;
 * the weekly digest fires on SUNDAY ≥ 09:00 IST, idempotent per ISO week).
 *
 * How "due" works: each job keeps a small JSON state in the Setting table
 * (lastRunAt, lastOkAt, lastError, runs, lastPeriodKey). A run is claimed
 * BEFORE it executes (claim-then-run) so parallel instances never double-run.
 *
 * Job catalogue (all quota-safe, staggered, DB-first):
 *   aqi-refresh    — every 12 min: recently served places + rotating city
 *                    slice + member locations, then family alert evaluation.
 *   ai-briefings   — peak windows, ≥2.5 h apart: Gemini briefings for the
 *                    worst cities BEFORE the pollution peaks (≤3 fresh/run).
 *   ai-verdicts    — same windows: compare-page AI verdicts (≤2 fresh/run).
 *   weekly-digest  — Sunday ≥ 09:00 IST per-member exposure summary.
 *   telegram-alerts — hourly pass over opted-in Telegram chats.
 *
 * This file is the PUBLIC FACADE: implementation lives in src/lib/scheduler/*
 * (clock, jobs, runners, tick). Re-exports only, so every existing import —
 * app code and tests — keeps working unchanged. Pure helpers (istParts,
 * inWindows, citySlice, jobDue, JOB_DEFS) are exported for unit tests — see
 * tests/unit/scheduler.test.ts. Key inputs: wall-clock epochs, the Setting
 * table, the cached AQI network. Key outputs: tick reports, job summaries.
 * Failure modes: per-item failures are caught and reported; a failed job
 * retries on the next tick (calendar jobs only get their idempotency marker
 * on success); the tick itself never throws to its callers.
 */

export {
  IST_OFFSET_MIN,
  istParts,
  istLabel,
  PEAK_WINDOWS,
  SUNDAY_DIGEST_MINUTE,
  inWindows,
} from './scheduler/clock'
export type { IstParts, Window } from './scheduler/clock'

export { JOB_DEFS, jobDefById, jobDue } from './scheduler/jobs'
export type { JobDef, JobState } from './scheduler/jobs'

export { citySlice } from './scheduler/runners'

export { runDueJobs, maybeTick, schedulerSnapshot, TICK_MIN_GAP_MS } from './scheduler/tick'
export type { TickJobResult, TickReport, SchedulerSnapshot } from './scheduler/tick'
