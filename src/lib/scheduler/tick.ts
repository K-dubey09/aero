/**
 * @module scheduler/tick
 * The tick engine and its public surface: runDueJobs walks the catalogue in
 * priority order inside a soft wall-clock budget, claim-then-run (the state
 * write happens BEFORE the work so parallel instances never double-run),
 * guarded by a per-instance in-flight flag. maybeTick is the /health-driven
 * heartbeat throttled through the Setting table; schedulerSnapshot is the
 * read-only ops view. Also fires the idempotent Telegram webhook registration
 * and the RAG embedding drain as fire-and-forget side tasks.
 */

import { db, ensureSchema } from '../db'
import { ragTick } from '../rag'
import { runTelegramAlerts, ensureTelegramWebhook } from '../telegram-bot'
import { istLabel } from './clock'
import { JOB_DEFS, jobDue, readJobState, writeJobState, type JobDef, type JobState } from './jobs'
import { runAqiRefresh, runBriefings, runVerdicts, runDigest } from './runners'

/* ------------------------------------------------------------ tick engine */

export interface TickJobResult {
  id: string
  title: string
  ran: boolean
  ok?: boolean
  tookMs?: number
  summary?: unknown
  error?: string
}

export interface TickReport {
  ok: boolean
  startedAt: string
  istTime: string
  tookMs: number
  ran: TickJobResult[]
  skipped: Array<{ id: string; reason: string }>
}

const g = globalThis as typeof globalThis & { __aeroTickInFlight?: boolean }

/**
 * Run every job that is due, in priority order, inside a soft wall-clock
 * budget. Claim-then-run: the state write happens BEFORE the work so two
 * instances (or two pings) can never double-execute a job.
 */
export async function runDueJobs(opts: { deadlineMs?: number } = {}): Promise<TickReport> {
  const t0 = Date.now()
  const deadline = opts.deadlineMs ?? 45_000
  const report: TickReport = {
    ok: true,
    startedAt: new Date(t0).toISOString(),
    istTime: istLabel(t0),
    tookMs: 0,
    ran: [],
    skipped: [],
  }

  if (g.__aeroTickInFlight) {
    report.skipped.push({ id: '*', reason: 'a tick is already running in this instance' })
    report.tookMs = Date.now() - t0
    return report
  }
  g.__aeroTickInFlight = true

  try {
    await ensureSchema()
    // self-healing bot registration — idempotent, daily TTL, never throws.
    void ensureTelegramWebhook().catch(() => undefined)

    for (const def of JOB_DEFS) {
      if (Date.now() - t0 > deadline) {
        report.skipped.push({ id: def.id, reason: 'tick deadline reached' })
        continue
      }
      const state = await readJobState(def.id)
      const verdict = jobDue(def, state, Date.now())
      if (!verdict.due) {
        report.skipped.push({ id: def.id, reason: verdict.reason })
        continue
      }

      // ---- claim: lastRunAt is written BEFORE the work starts
      const claimed: JobState = {
        ...state,
        lastRunAt: new Date().toISOString(),
        runs: state.runs + 1,
      }
      await writeJobState(def.id, claimed)

      const jt0 = Date.now()
      try {
        const summary =
          def.id === 'aqi-refresh' ? await runAqiRefresh()
            : def.id === 'ai-briefings' ? await runBriefings()
              : def.id === 'ai-verdicts' ? await runVerdicts()
                : def.id === 'telegram-alerts' ? await runTelegramAlerts()
                  : await runDigest()

        const done: JobState = {
          ...claimed,
          lastOkAt: new Date().toISOString(),
          lastError: null,
          lastTookMs: Date.now() - jt0,
          // calendar jobs get their idempotency marker only on success, so a
          // failed digest retries on the next tick instead of vanishing
          lastPeriodKey: verdict.periodKey ?? state.lastPeriodKey,
        }
        await writeJobState(def.id, done)
        report.ran.push({ id: def.id, title: def.title, ran: true, ok: true, tookMs: done.lastTookMs ?? 0, summary })
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'job failed'
        await writeJobState(def.id, { ...claimed, lastError: msg, lastTookMs: Date.now() - jt0 })
        report.ran.push({ id: def.id, title: def.title, ran: true, ok: false, tookMs: Date.now() - jt0, error: msg })
      }
    }
  } catch (err) {
    report.ok = false
    report.skipped.push({ id: '*', reason: err instanceof Error ? err.message : 'tick failed' })
  } finally {
    g.__aeroTickInFlight = false
  }

  report.tookMs = Date.now() - t0
  return report
}

/* ------------------------------------------------------------ public surface */

/** Minimum gap between background ticks triggered by /health pings. */
export const TICK_MIN_GAP_MS = 55_000
const LAST_TICK_KEY = 'sched:lastTick'

/**
 * The heartbeat a pinger drives. Throttled globally through the Setting
 * table: at most one real tick per TICK_MIN_GAP_MS no matter how often
 * /health is hit. `force` bypasses the gap (used by /api/cron/tick?force=1).
 */
export async function maybeTick(force = false): Promise<{ ran: boolean; reason?: string; report?: TickReport }> {
  const now = Date.now()
  try {
    await ensureSchema()
    if (!force) {
      const row = await db.setting.findUnique({ where: { key: LAST_TICK_KEY } })
      const last = row ? Date.parse(row.value) : NaN
      if (Number.isFinite(last) && now - last < TICK_MIN_GAP_MS) {
        return { ran: false, reason: `tick gap (${Math.ceil((TICK_MIN_GAP_MS - (now - last)) / 1000)}s left) — jobs still gated individually` }
      }
    }
    await db.setting.upsert({
      where: { key: LAST_TICK_KEY },
      create: { key: LAST_TICK_KEY, value: new Date(now).toISOString() },
      update: { value: new Date(now).toISOString() },
    })
    // RAG embedding drain — bounded, fire-and-forget, never affects the tick
    // report or the /health job catalogue. Pending chunks (fresh AQI summaries,
    // persisted AI answers, version bumps) become vectors here, off the hot path.
    // v1.0.0 fix: the drain starts BEFORE the job pass — a throwing job runner
    // must never starve the vector store (caught live: an aqi-refresh upstream
    // failure skipped the knowledge seed entirely).
    void ragTick().catch(() => undefined)
    const report = await runDueJobs()
    return { ran: true, report }
  } catch (err) {
    return { ran: false, reason: err instanceof Error ? err.message : 'tick failed' }
  }
}

export interface SchedulerSnapshot {
  istTime: string
  lastTickAt: string | null
  tickGapSec: number
  jobs: Array<{
    id: string
    title: string
    lastRunAt: string | null
    lastOkAt: string | null
    lastError: string | null
    runs: number
    dueNow: boolean
    reason: string
    /** IST window label, e.g. "05:30-10:30 & 16:00-21:30 IST" */
    schedule: string
  }>
}

function scheduleLabel(def: JobDef): string {
  if (def.id === 'weekly-digest') return 'Sunday >= 09:00 IST (per ISO week)'
  if (def.id === 'aqi-refresh') return 'every 12 min'
  const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  return def.windows?.map((w) => `${fmt(w.start)}-${fmt(w.end)} IST`).join(' & ') ?? 'always'
}

/** Read-only view of every job's state — powers /health and the tick report. */
export async function schedulerSnapshot(): Promise<SchedulerSnapshot> {
  await ensureSchema()
  const now = Date.now()
  const lastTickRow = await db.setting.findUnique({ where: { key: LAST_TICK_KEY } }).catch(() => null)
  const jobs: NonNullable<SchedulerSnapshot['jobs']> = []
  for (const def of JOB_DEFS) {
    const state = await readJobState(def.id)
    const verdict = jobDue(def, state, now)
    jobs.push({
      id: def.id,
      title: def.title,
      lastRunAt: state.lastRunAt,
      lastOkAt: state.lastOkAt,
      lastError: state.lastError,
      runs: state.runs,
      dueNow: verdict.due,
      reason: verdict.reason,
      schedule: scheduleLabel(def),
    })
  }
  return {
    istTime: istLabel(now),
    lastTickAt: lastTickRow?.value ?? null,
    tickGapSec: Math.round(TICK_MIN_GAP_MS / 1000),
    jobs,
  }
}
