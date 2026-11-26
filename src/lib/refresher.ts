/**
 * Background refresher for long-running deployments (Docker, Render, Railway,
 * VPS, local `next start`).
 *
 * Every 5 minutes it:
 *   1. re-fetches recently served air-data keys (staggered, capped per tick)
 *      and stores the snapshots in the backend cache — users keep reading from
 *      the database, the upstream APIs only ever see ONE polite request per
 *      place per period
 *   2. evaluates family alert thresholds and sends any due PWA push alerts
 *
 * On ephemeral serverless platforms this is a no-op: there the caches are
 * kept warm by stale-while-revalidate reads plus the twice-daily cron prefetch
 * (vercel.json → /api/cron/prefetch).
 */
import { hotKeyList } from './kv-cache'
import { refreshKey } from './data-store'
import { evaluateAlerts } from './alerts'

const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

const INTERVAL_MS = 12 * 60_000 // 10-15 minute freshness policy (with the cron heartbeat covering cold instances)
const MAX_KEYS_PER_TICK = 30
const STAGGER_MS = 250 // spread refreshes so they never fire as a burst

let started = false

async function tick(): Promise<void> {
  const keys = hotKeyList().filter((k) => k.startsWith('data:'))
  for (const key of keys.slice(0, MAX_KEYS_PER_TICK)) {
    try {
      await refreshKey(key)
    } catch {
      /* the stale copy keeps serving; next tick retries */
    }
    await new Promise((r) => setTimeout(r, STAGGER_MS))
  }
  await evaluateAlerts()
}

/** Idempotent — safe to call from instrumentation on every server start. */
export function startRefresher(): void {
  if (started || IS_SERVERLESS) return
  started = true
  const timer = setInterval(() => {
    void tick()
  }, INTERVAL_MS)
  // never keep the event loop alive just for the refresher
  ;(timer as unknown as { unref?: () => void }).unref?.()
  console.log('[refresher] background data refresh active (every 5 min, staggered)')
}
