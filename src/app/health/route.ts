import { NextResponse, after } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { aiProviderInfo } from '@/lib/ai-provider'
import { stationEnabled } from '@/lib/air-station'
import { probeCpcbFeed, getCpcbFeed } from '@/lib/cpcb-server'
import { istLabel, maybeTick, schedulerSnapshot, TICK_MIN_GAP_MS } from '@/lib/scheduler'
import { telegramStatus, ensureTelegramWebhook } from '@/lib/telegram-bot'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const APP_VERSION = '3.6.0'

/**
 * /health — the single URL an external scheduler bot pings (every 1-5 min).
 *
 * It is deliberately cheap and PUBLIC (uptime monitors cannot send secrets):
 *   1. verifies the backend database (the permanent Turso store) answers
 *   2. reports the AI subsystem state (env-level, no model call)
 *   3. reports every built-in scheduled job's IST schedule + last run + due
 *      state — the whole ops picture in one JSON
 *   4. kicks the built-in scheduler in the background via `after()` — the
 *      tick is throttled (one per TICK_MIN_GAP_MS) and every job is gated by
 *      its own IST window + cooldown + idempotency key, so ANY ping rate is
 *      safe and no GitHub Actions minutes are needed
 *
 * Returns 200 while the data plane is healthy, 503 when the database is
 * unreachable (a real uptime signal for monitors).
 *
 * Prefer an authenticated ping? Use /api/cron/tick with
 * `Authorization: Bearer $CRON_SECRET` — it runs the same jobs and returns
 * the full report synchronously.
 */
export async function GET() {
  const t0 = Date.now()

  let dbOk = true
  let dbError: string | null = null
  let scheduler: Awaited<ReturnType<typeof schedulerSnapshot>> | null = null
  try {
    await ensureSchema()
    await db.$queryRawUnsafe('SELECT 1')
    scheduler = await schedulerSnapshot()
  } catch (err) {
    dbOk = false
    dbError = err instanceof Error ? err.message : 'database unreachable'
  }

  const info = aiProviderInfo()

  // Fire the throttled background tick — this is what lets a dumb pinger
  // drive the whole ops schedule (AQI heartbeat, pre-peak AI warming,
  // Sunday digest, Telegram alerts) with zero extra infrastructure.
  after(() => {
    void maybeTick().catch(() => undefined)
    // self-heal the Telegram webhook registration once a day (no-op without a token)
    void ensureTelegramWebhook().catch(() => undefined)
  })

  const [cpcbProbe, feed] = await Promise.all([probeCpcbFeed(), getCpcbFeed().catch(() => null)])
  const feedParsedAt = feed ? Date.parse(feed.fetchedAt) : NaN
  const feedAgeMin = Number.isFinite(feedParsedAt) ? Math.round((Date.now() - feedParsedAt) / 60000) : null

  const body = {
    ok: dbOk,
    service: 'aeroguard',
    version: APP_VERSION,
    time: {
      utc: new Date(t0).toISOString(),
      ist: istLabel(t0),
      timezone: 'UTC+05:30',
    },
    db: dbOk ? 'ok' : `error: ${dbError}`,
    ai: {
      provider: info.provider,
      model: info.model,
      live: info.live,
    },
    cpcb: {
      // official data.gov.in CPCB CAAQMS feed — the keyless primary ground-truth source
      feed: cpcbProbe.ok ? 'ok' : 'unreachable',
      latencyMs: cpcbProbe.latencyMs,
      lastFeedAgeMin: feedAgeMin,
      waqiFallback: stationEnabled(),
    },
    channels: {
      telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
      pwaPush: true,
    },
    telegramBot: telegramStatus(),
    scheduler: scheduler ?? null,
    tick: {
      minGapSec: Math.round(TICK_MIN_GAP_MS / 1000),
      note: 'every ping of /health triggers one throttled scheduler tick; jobs run only when their IST window + cooldown allows',
    },
    endpoints: {
      tick: '/api/cron/tick (Authorization: Bearer $CRON_SECRET, or ?key=)',
      aiStatus: '/api/ai-status',
    },
    tookMs: Date.now() - t0,
  }

  return NextResponse.json(body, {
    status: dbOk ? 200 : 503,
    headers: { 'Cache-Control': 'no-store' },
  })
}
