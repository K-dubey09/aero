/**
 * The built-in ops scheduler — every background job the deployment needs,
 * gated by IST (UTC+05:30) wall-clock windows and the calendar, so a single
 * dumb ping (an uptime monitor, a free cron bot, even a browser tab) at
 * /health or /api/cron/tick every few minutes is enough to run everything
 * exactly on time. No GitHub Actions minutes, no paid schedulers.
 *
 * How the clock works: jobs are defined against INDIAN time while servers
 * run in UTC. istParts() converts any epoch to IST; windows are expressed in
 * IST minutes-of-day; the weekly digest fires on SUNDAY ≥ 09:00 IST and is
 * idempotent per ISO week, so double scheduling is harmless.
 *
 * How "due" works: each job keeps a small JSON state in the Setting table
 * (lastRunAt, lastOkAt, lastError, runs, lastPeriodKey). A run is claimed
 * BEFORE it executes (claim-then-run) so parallel instances never double-run.
 *
 * Job catalogue (all quota-safe, staggered, DB-first):
 *   aqi-refresh    — every 12 min: refreshes recently-served places + a
 *                    rotating slice of the monitored city network + member
 *                    locations, then evaluates family alerts (threshold +
 *                    predictive) on the fresh snapshots.
 *   ai-briefings   — 05:30-10:30 & 16:00-21:30 IST, ≥2.5 h apart: bakes
 *                    Gemini briefings for the worst cities BEFORE the
 *                    pollution peaks (≤3 fresh generations per run, governor-
 *                    paced, DB-cached).
 *   ai-verdicts    — same windows: pre-warms compare-page AI verdicts
 *                    (≤2 fresh generations per run).
 *   weekly-digest  — Sunday ≥ 09:00 IST: the per-member weekly exposure
 *                    summary (Web Push + Telegram fallback), once per week.
 *
 * Pure helpers (istParts, inWindows, citySlice, jobDue, JOB_DEFS) are
 * exported for unit tests — see tests/unit/scheduler.test.ts.
 */
import { db, ensureSchema } from './db'
import { ragTick } from './rag'
import { hotKeyList } from './kv-cache'
import { airKeyFromParams, getAirQuality, refreshKey } from './data-store'
import { CITIES, categoryFor } from './aqi'
import { evaluateAlerts } from './alerts'
import { resolveBriefing } from './briefing-engine'
import { resolveInsight } from './insight-engine'
import { runWeeklyDigest, isoWeekKey } from './weekly-digest'
import { runTelegramAlerts, ensureTelegramWebhook } from './telegram-bot'
import { quotaStats } from './ai-quota'

/* ------------------------------------------------------------ IST clock */

/** India Standard Time = UTC+05:30. */
export const IST_OFFSET_MIN = 330

export interface IstParts {
  /** 0-23 IST */
  hour: number
  /** 0-59 IST */
  minute: number
  /** 0 = Sunday … 6 = Saturday (IST) */
  weekday: number
  /** minutes since IST midnight (0-1439) */
  minuteOfDay: number
  /** calendar date in IST, "YYYY-MM-DD" */
  dateISO: string
}

/** Convert any epoch (ms) into India wall-clock parts. Pure. */
export function istParts(now: number = Date.now()): IstParts {
  const d = new Date(now + IST_OFFSET_MIN * 60_000)
  return {
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(),
    minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes(),
    dateISO: d.toISOString().slice(0, 10),
  }
}

/** "HH:MM" IST label for logs and health reports. */
export function istLabel(now: number = Date.now()): string {
  const t = istParts(now)
  return `${t.dateISO} ${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')} IST`
}

/* ------------------------------------------------------------ windows */

export interface Window {
  /** inclusive IST minute-of-day */
  start: number
  /** exclusive IST minute-of-day */
  end: number
}

/** The pollution peaks this app is built around: morning smog + evening rush. */
export const PEAK_WINDOWS: Window[] = [
  { start: 330, end: 630 }, // 05:30-10:30 IST
  { start: 960, end: 1290 }, // 16:00-21:30 IST
]

export const SUNDAY_DIGEST_MINUTE = 540 // 09:00 IST

/** Is `minuteOfDay` inside any window? Start inclusive, end exclusive. Pure. */
export function inWindows(minuteOfDay: number, windows: Window[]): boolean {
  return windows.some((w) => minuteOfDay >= w.start && minuteOfDay < w.end)
}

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

async function readJobState(id: string): Promise<JobState> {
  try {
    const row = await db.setting.findUnique({ where: { key: STATE_PREFIX + id } })
    if (!row) return freshState()
    return { ...freshState(), ...(JSON.parse(row.value) as Partial<JobState>) }
  } catch {
    return freshState()
  }
}

async function writeJobState(id: string, state: JobState): Promise<void> {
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

/* ------------------------------------------------------------ pure slice math */

/**
 * Which slice of the city network does run #`runIndex` refresh? Pure.
 * Consecutive runs walk the whole list: ceil(total/count) runs cover every
 * city exactly once (wrap-around included).
 */
export function citySlice(total: number, count: number, runIndex: number): { start: number; picked: number[] } {
  if (total <= 0 || count <= 0) return { start: 0, picked: [] }
  const laps = Math.ceil(total / count)
  const start = ((runIndex % laps) * count) % total
  const picked: number[] = []
  const n = Math.min(count, total)
  for (let i = 0; i < n; i++) picked.push((start + i) % total)
  return { start, picked }
}

/* ------------------------------------------------------------ runners */

/** Polite pacing between upstream touches — never a burst. */
const STAGGER_MS = 150
/** Never spend more than this inside one aqi-refresh run. */
const REFRESH_BUDGET_MS = 22_000
const MAX_HOT_KEYS = 10 // recently served places — freshest first priority
const CITY_SLICE = 15 // rotating: 5 runs × 12 min ≈ full 70-city network hourly
const MAX_MEMBER_LOCS = 12

interface CachedAir {
  aqi: number
  city: { name: string; region: string }
  category: { label: string }
  dominant: { name?: string; full?: string } | null
  pollutants: Array<{ name: string; value: number | null; unit: string }>
  weather: { temperature: number | null; windSpeed: number | null; humidity: number | null }
  trend: { direction: string; deltaPct: number }
  bestWindow: { pretty: string } | null
}

/** Read a ranked (worst-first) view of the monitored network from the DB ONLY. */
async function rankedFromCache(): Promise<Array<{ label: string; aqi: number; params: URLSearchParams; air: CachedAir }>> {
  const ranked: Array<{ label: string; aqi: number; params: URLSearchParams; air: CachedAir }> = []
  for (const city of CITIES) {
    const params = new URLSearchParams({ city: city.id })
    const { key } = airKeyFromParams(params)
    try {
      const row = await db.dataCache.findUnique({ where: { key } })
      if (!row) continue
      const air = JSON.parse(row.payload) as CachedAir
      if (!air || !Number.isFinite(air.aqi)) continue
      ranked.push({ label: city.name, aqi: air.aqi, params, air })
    } catch { /* skip malformed rows — they rank in on a later run */ }
  }
  ranked.sort((a, b) => b.aqi - a.aqi)
  return ranked
}

async function runAqiRefresh(): Promise<Record<string, unknown>> {
  const t0 = Date.now()
  const refreshed: string[] = []
  const failed: string[] = []
  const state = await readJobState('aqi-refresh')

  // 1. recently served places — the ones users are actually looking at
  const hot = hotKeyList().filter((k) => k.startsWith('data:'))
  for (const key of hot.slice(0, MAX_HOT_KEYS)) {
    if (Date.now() - t0 > REFRESH_BUDGET_MS) break
    try {
      if (await refreshKey(key)) refreshed.push(key)
    } catch {
      failed.push(key)
    }
    await new Promise((r) => setTimeout(r, STAGGER_MS))
  }

  // 2. rotating slice of the monitored city network — consecutive runs cover
  //    the full list; nothing ever waits more than ~an hour for freshness
  const { start, picked } = citySlice(CITIES.length, CITY_SLICE, state.runs)
  for (const idx of picked) {
    if (Date.now() - t0 > REFRESH_BUDGET_MS) break
    const city = CITIES[idx]
    try {
      await getAirQuality(new URLSearchParams({ city: city.id }))
      refreshed.push(`city:${city.id}`)
    } catch {
      failed.push(`city:${city.id}`)
    }
    await new Promise((r) => setTimeout(r, STAGGER_MS))
  }

  // 3. member locations — the air that powers personal alerts
  const members = await db.familyMember.findMany()
  const seen = new Set<string>()
  let memberCount = 0
  for (const m of members) {
    if (m.locLat == null || m.locLon == null) continue
    if (memberCount >= MAX_MEMBER_LOCS) break
    const k = `${m.locLat.toFixed(2)},${m.locLon.toFixed(2)}`
    if (seen.has(k)) continue
    seen.add(k)
    if (Date.now() - t0 > REFRESH_BUDGET_MS) break
    try {
      await getAirQuality(new URLSearchParams({ lat: String(m.locLat), lon: String(m.locLon) }))
      refreshed.push(`member:${k}`)
      memberCount++
    } catch {
      failed.push(`member:${k}`)
    }
    await new Promise((r) => setTimeout(r, STAGGER_MS))
  }

  // 4. family alerts on the fresh snapshots (threshold + predictive + Telegram fallback)
  const alerts = await evaluateAlerts()

  return {
    hotRefreshed: hot.slice(0, MAX_HOT_KEYS).length,
    citySlice: { start, size: picked.length, network: CITIES.length },
    refreshed: refreshed.length,
    failed: failed.length,
    alerts,
    sampled: refreshed.slice(0, 8),
  }
}

/** Max FRESH (uncached) AI generations per run — the "subtle, staggered" rule. */
const MAX_FRESH_BRIEFINGS = 3
const MAX_FRESH_VERDICTS = 2
const AI_BUDGET_MS = 30_000

async function runBriefings(): Promise<Record<string, unknown>> {
  const t0 = Date.now()
  const ranked = await rankedFromCache()
  const members = await db.familyMember.findMany()
  const alertable = members.filter(
    (m): m is typeof m & { alertThreshold: number; locLat: number; locLon: number } =>
      m.alertThreshold != null && m.locLat != null && m.locLon != null,
  )

  const targets: Array<{ params: URLSearchParams; air: CachedAir; place: string }> = ranked
    .slice(0, 8)
    .map((r) => ({ params: r.params, air: r.air, place: r.air.city?.name || r.label }))
  for (const m of alertable) {
    const params = new URLSearchParams({ lat: String(m.locLat), lon: String(m.locLon) })
    const { key } = airKeyFromParams(params)
    try {
      const row = await db.dataCache.findUnique({ where: { key } })
      if (!row) continue
      const air = JSON.parse(row.payload) as CachedAir
      if (air && Number.isFinite(air.aqi)) targets.push({ params, air, place: 'Family member location' })
    } catch { /* skip */ }
  }

  let fresh = 0
  let cached = 0
  let degraded = 0
  for (const t of targets) {
    if (fresh >= MAX_FRESH_BRIEFINGS || Date.now() - t0 > AI_BUDGET_MS) break
    try {
      const air = t.air
      const result = await resolveBriefing({
        location: air.city?.name || t.place,
        aqi: air.aqi,
        category: air.category?.label ?? categoryFor(air.aqi).label,
        dominant: air.dominant?.full ?? air.dominant?.name ?? 'PM2.5',
        readings: air.pollutants.map((p) => `${p.name} ${p.value ?? '–'}${p.unit}`).join(', '),
        weather: air.weather.temperature != null
          ? `${air.weather.temperature}°C, wind ${air.weather.windSpeed ?? '–'} km/h, humidity ${air.weather.humidity ?? '–'}%`
          : 'unavailable',
        dispersion: air.weather.windSpeed != null
          ? (air.weather.windSpeed < 8 ? 'calm wind — pollutants accumulating' : 'breezy — dispersing')
          : 'unknown',
        trend: `${air.trend.direction} (${air.trend.deltaPct > 0 ? '+' : ''}${air.trend.deltaPct}% next 6h)`,
        bestWindow: air.bestWindow?.pretty ?? null,
        past24h: 'covered by the hourly series',
        next24h: 'covered by the forecast series',
        weekly: 'covered by the daily aggregates',
        whoNote: 'computed from live readings',
        activities: 'computed by the activity planner',
      })
      if (result.cached) cached++
      else if (result.degraded) degraded++
      else fresh++
    } catch { /* one briefing failing must not break the run */ }
  }

  return {
    candidates: targets.length,
    fresh,
    cached,
    degraded,
    capped: fresh >= MAX_FRESH_BRIEFINGS,
    worst: ranked.slice(0, 3).map((r) => ({ city: r.air.city?.name ?? r.label, aqi: r.aqi })),
    quota: quotaStats(),
  }
}

async function runVerdicts(): Promise<Record<string, unknown>> {
  const t0 = Date.now()
  const ranked = await rankedFromCache()
  if (ranked.length < 2) return { candidates: ranked.length, fresh: 0, cached: 0, reason: 'network not warmed yet' }

  const dirtiest = { name: ranked[0].air.city?.name || ranked[0].label, aqi: ranked[0].aqi }
  const cleanest = { name: ranked[ranked.length - 1].air.city?.name || ranked[ranked.length - 1].label, aqi: ranked[ranked.length - 1].aqi }

  let fresh = 0
  let cached = 0
  let degraded = 0
  for (let i = 0; i < Math.min(6, ranked.length); i++) {
    if (fresh >= MAX_FRESH_VERDICTS || Date.now() - t0 > AI_BUDGET_MS) break
    const r = ranked[i]
    try {
      const result = await resolveInsight({
        mode: 'compare',
        location: r.air.city?.name || r.label,
        aqi: r.aqi,
        category: r.air.category?.label,
        dominant: r.air.dominant?.full ?? r.air.dominant?.name ?? 'PM2.5',
        trend: `${r.air.trend?.direction ?? 'stable'} (${r.air.trend?.deltaPct != null && r.air.trend.deltaPct > 0 ? '+' : ''}${r.air.trend?.deltaPct ?? 0}% next 6h)`,
        bestWindow: r.air.bestWindow?.pretty ?? null,
        compare: {
          rank: i + 1,
          total: ranked.length,
          myAqi: r.aqi,
          dirtiest,
          cleanest,
        },
      })
      if (result.cached) cached++
      else if (result.degraded) degraded++
      else fresh++
    } catch { /* one verdict failing must not break the run */ }
  }

  return { candidates: Math.min(6, ranked.length), fresh, cached, degraded, capped: fresh >= MAX_FRESH_VERDICTS, quota: quotaStats() }
}

async function runDigest(): Promise<Record<string, unknown>> {
  const result = await runWeeklyDigest()
  if (!result.ran && result.reason && !result.reason.startsWith('already')) {
    // nothing to do this week (e.g. zero members with locations) — still
    // mark the period complete so the scheduler stops retrying it
    return { ...result, marked: true }
  }
  return { ...result }
}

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
    const report = await runDueJobs()
    // RAG embedding drain — bounded, fire-and-forget, never affects the tick
    // report or the /health job catalogue. Pending chunks (fresh AQI summaries,
    // persisted AI answers, version bumps) become vectors here, off the hot path.
    void ragTick().catch(() => undefined)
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
