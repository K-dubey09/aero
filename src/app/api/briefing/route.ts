import { NextRequest, NextResponse } from 'next/server'
import { AI_LIMITS, rateLimitGlobal, rateLimitHeaders, subjectKey } from '@/lib/rate-limit'
import { getSessionUser } from '@/lib/auth'
import { sameOriginGuard } from '@/lib/origin-guard'
import { resolveBriefing, type BriefingInput } from '@/lib/briefing-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * AI daily briefing — a mission-control situation report.
 *
 * Served from the backend's persistent AI cache: one Gemini call per
 * (location, AQI band, trend, hour) worldwide, persisted in SQLite, with the
 * NLP copilot and a deterministic template as the safety net. Rate limits
 * only gate cache-miss regeneration, never cached reads.
 */

export async function POST(req: NextRequest) {
  // only the AeroGuard app may spend AI quota here (blocks third-party sites)
  const blocked = sameOriginGuard(req)
  if (blocked) return blocked

  const body = (await req.json().catch(() => null)) as BriefingInput | null
  if (!body || !body.location || body.aqi == null) {
    return NextResponse.json({ error: 'Missing briefing context' }, { status: 400 })
  }

  // rate limit per account (or IP for guests) — cached answers bypass this
  // because a hit never reaches the model layer
  const session = await getSessionUser(req)
  const gate = await rateLimitGlobal(subjectKey(req, session?.uid, 'briefing'), AI_LIMITS.briefing)
  if (!gate.ok) {
    return NextResponse.json(
      { error: `Rate limit reached — try again in ~${gate.retryAfterSec}s.` },
      { status: 429, headers: rateLimitHeaders(gate) },
    )
  }

  const result = await resolveBriefing(body)
  return NextResponse.json(
    {
      briefing: result.briefing,
      degraded: result.degraded,
      cached: result.cached,
      ...(result.stale ? { stale: true } : {}),
      ...(result.source ? { source: result.source } : {}),
      ...(result.model ? { model: result.model } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    },
    { status: 200 },
  )
}
