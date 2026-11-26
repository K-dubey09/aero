/**
 * Next.js instrumentation hook — runs once per server process start.
 * Boots the background cache refresher + alert engine on long-running hosts.
 * On serverless platforms the refresher self-disables (cron + SWR instead).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  try {
    const { startRefresher } = await import('./lib/refresher')
    startRefresher()
  } catch (err) {
    console.warn('[instrumentation] refresher failed to start:', err instanceof Error ? err.message : err)
  }
}
