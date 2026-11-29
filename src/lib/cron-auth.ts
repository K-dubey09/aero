/**
 * Shared authentication gate for every /api/cron/* endpoint.
 *
 * FAIL-CLOSED in production (P0):
 *   - CRON_SECRET missing in production → 503 (closed, not open). An
 *     unauthenticated stranger must never be able to drive the scheduler
 *     (AQI refreshes, AI briefing generation, predictive alerts, digests).
 *   - Secrets travel in the `Authorization: Bearer` header ONLY. The legacy
 *     `?key=` query escape is dev/test-only: secrets in URLs leak into
 *     access logs, monitors and analytics.
 *   - In development/test an unconfigured CRON_SECRET keeps the historical
 *     open mode so `npm run dev` stays zero-config (log line marks it).
 *
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET` automatically when
 * the env var exists, so the two vercel.json crons keep working unchanged.
 */
import { timingSafeEqual } from 'node:crypto'
import type { NextRequest } from 'next/server'

export interface CronAuthResult {
  ok: boolean
  /** 200 = allowed, 401 = bad credentials, 503 = misconfigured production */
  status: 200 | 401 | 503
  reason: string
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false // length leak only — content compared timing-safe
  return timingSafeEqual(ba, bb)
}

export function cronAuthorized(req: NextRequest): CronAuthResult {
  const secret = process.env.CRON_SECRET?.trim()

  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      return {
        ok: false,
        status: 503,
        reason: 'CRON_SECRET is not configured — cron endpoints fail closed in production. ' +
          'Set CRON_SECRET in the hosting environment (Vercel Cron then sends the Bearer header automatically).',
      }
    }
    console.warn('[cron] CRON_SECRET not set — dev/test open mode; endpoints only run due, DB-gated jobs')
    return { ok: true, status: 200, reason: 'dev open mode' }
  }

  const header = req.headers.get('authorization') ?? ''
  if (safeEqual(header, `Bearer ${secret}`)) return { ok: true, status: 200, reason: 'bearer' }

  // headerless pingers (some free monitors cannot send headers) — outside
  // production ONLY, and only via ?key= which never applies to real deployments
  if (process.env.NODE_ENV !== 'production') {
    const url = new URL(req.url)
    if (safeEqual(url.searchParams.get('key') ?? '', secret)) return { ok: true, status: 200, reason: 'query key (dev only)' }
  }

  return { ok: false, status: 401, reason: 'invalid or missing bearer token' }
}
