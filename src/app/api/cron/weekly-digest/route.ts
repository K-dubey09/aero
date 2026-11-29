import { NextRequest, NextResponse } from 'next/server'
import { cronAuthorized } from '@/lib/cron-auth'
import { runWeeklyDigest } from '@/lib/weekly-digest'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Per-member WEEKLY DIGEST — Sunday exposure summary.
 *
 * vercel.json schedules this Sunday 09:00 IST (03:30 UTC) as a backup, and
 * the built-in scheduler fires it from the Sunday >= 09:00 IST window (see
 * src/lib/scheduler.ts). Every family member with a location gets one push
 * (plus the Telegram fallback) summarising the week they had:
 * average AQI, worst and cleanest day, days above their personal limit.
 *
 * Idempotent per ISO week — double scheduling is harmless.
 *
 * Security: `Authorization: Bearer $CRON_SECRET` — required when the env var
 * is set.
 */
export async function GET(req: NextRequest) {
  const auth = cronAuthorized(req)
  if (!auth.ok) {
    return NextResponse.json({ error: 'Unauthorized', reason: auth.reason }, { status: auth.status })
  }
  const result = await runWeeklyDigest()
  return NextResponse.json({ ok: true, ...result }, { status: 200 })
}
