import { NextRequest, NextResponse } from 'next/server'
import { cronAuthorized } from '@/lib/cron-auth'
import { istLabel, runDueJobs, schedulerSnapshot } from '@/lib/scheduler'
import { requestId as reqId, logEvent } from '@/lib/obs'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * /api/cron/tick — the built-in scheduler's control endpoint.
 *
 * An external cron bot (cron-job.org, UptimeRobot, Better Stack, anything
 * that can GET a URL every 1-5 minutes) pings this endpoint INSTEAD of
 * burning GitHub Actions minutes. Every background job the system needs is
 * built in and gated by IST (UTC+05:30) time + calendar:
 *
 *   aqi-refresh    every 12 min          — DB-first AQI heartbeat + alerts
 *   ai-briefings   05:30-10:30 & 16:00-21:30 IST, >=2.5 h apart — pre-peak
 *                  briefing warm (staggered, <=3 fresh generations per run)
 *   ai-verdicts    same windows          — compare-page verdict warm (<=2/run)
 *   weekly-digest  Sunday >= 09:00 IST    — per-member weekly exposure digest
 *
 * The endpoint runs ONLY the jobs that are currently due (each job keeps a
 * claim-then-run state in the database, so parallel pings never double-run
 * anything) and answers with the full per-job report.
 *
 * Security (fail-closed): `Authorization: Bearer $CRON_SECRET` — required in
 * production (503 when unset, 401 when wrong). See src/lib/cron-auth.ts.
 */
export async function GET(req: NextRequest) {
  const rid = reqId(req)
  const t0 = Date.now()
  const auth = cronAuthorized(req)
  if (!auth.ok) {
    logEvent('warn', rid, { route: '/api/cron/tick', status: auth.status, reason: auth.reason })
    return NextResponse.json({ error: 'Unauthorized', reason: auth.reason }, { status: auth.status })
  }
  try {
    // Direct run — bypasses the /health tick gap on purpose: an explicit
    // authenticated ping is an explicit "run what's due now".
    const report = await runDueJobs()
    const snapshot = await schedulerSnapshot().catch(() => null)
    logEvent('request', rid, {
      route: '/api/cron/tick',
      durationMs: Date.now() - t0,
      ran: (report.ran ?? []).map((j: { id?: string }) => j?.id).join(','),
      skipped: (report.skipped ?? []).length,
    })
    return NextResponse.json(
      { ...report, snapshot, authorized: true, tookMs: Date.now() - t0 },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'tick failed',
        istTime: istLabel(t0),
        tookMs: Date.now() - t0,
      },
      { status: 500 },
    )
  }
}
