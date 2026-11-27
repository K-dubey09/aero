/**
 * Endpoint hardening — keeps the AI endpoints usable by the AeroGuard web app
 * while rejecting random third-party callers before any model quota is spent.
 *
 * Layered defence (with the DB-backed rate limiter and the Telegram/cron
 * secret gates, which live in their own modules):
 *   1. Browsers mark cross-site calls with `sec-fetch-site: cross-site` — refused.
 *   2. A foreign site's fetch carries an Origin that does not match the
 *      deployment host (x-forwarded-host) — refused.
 *   3. `sec-fetch-site: none` on a POST is not a browser navigation — refused.
 * Headerless server-side callers still pass this gate and are handled by the
 * rate limiter; API keys never leave the server either way.
 */

const BLOCK_MESSAGE = { error: 'This endpoint can only be used from the AeroGuard app.' }

/**
 * Returns a 403 Response when the caller is definitely cross-origin,
 * or null when the request may proceed.
 */
export function sameOriginGuard(req: Request): Response | null {
  const site = req.headers.get('sec-fetch-site')?.toLowerCase()

  if (site === 'cross-site' || site === 'unsafe-url') {
    return Response.json(BLOCK_MESSAGE, { status: 403 })
  }

  const origin = req.headers.get('origin')
  if (origin && origin !== 'null') {
    const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host')
    try {
      if (!host || new URL(origin).host !== host) {
        return Response.json(BLOCK_MESSAGE, { status: 403 })
      }
    } catch {
      return Response.json(BLOCK_MESSAGE, { status: 403 })
    }
  }

  const method = (req.method ?? 'GET').toUpperCase()
  if (site === 'none' && method !== 'GET' && method !== 'HEAD') {
    return Response.json(BLOCK_MESSAGE, { status: 403 })
  }

  return null
}
