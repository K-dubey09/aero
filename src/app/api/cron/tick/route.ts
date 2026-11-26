import { NextRequest, NextResponse } from 'next/server'
import { istLabel, runDueJobs, schedulerSnapshot } from '@/lib/scheduler'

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
 * Security: `Authorization: Bearer $CRON_SECRET`. Pingers that cannot send
 * headers may use `?key=$CRON_SECRET` instead. Without CRON_SECRET set the
 * endpoint is open (jobs are still individually gated — worst case a stranger
 * warms your cache).
 */
function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true // open mode — endpoint only runs due, DB-gated jobs
  const header = req.headers.get('authorization') ?? ''
  if (header === `Bearer ${secret}`) return true
  // headerless pingers (UptimeRobot free, some monitoring services)
  const url = new URL(req.url)
  return url.searchParams.get('key') === secret
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const t0 = Date.now()
  try {
    // Direct run — bypasses the /health tick gap on purpose: an explicit
    // authenticated ping is an explicit "run what's due now".
    const report = await runDueJobs()
    const snapshot = await schedulerSnapshot().catch(() => null)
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
