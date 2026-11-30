import { NextRequest, NextResponse } from 'next/server'
import { aiProviderInfo } from '@/lib/ai-provider'
import { resolveInsight, type InsightBody } from '@/lib/insight-engine'
import { AI_LIMITS, rateLimitGlobal, rateLimitHeaders, subjectKey } from '@/lib/rate-limit'
import { getSessionUser } from '@/lib/auth'
import { sameOriginGuard } from '@/lib/origin-guard'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Cached AI suggestions for the dashboard pages (see src/lib/insight-engine.ts
 * for the engine — this route adds auth-sensitive plumbing only).
 */
export async function POST(req: NextRequest) {
  // only the AeroGuard app may spend AI quota here (blocks third-party sites)
  const blocked = sameOriginGuard(req)
  if (blocked) return blocked

  const body = (await req.json().catch(() => null)) as InsightBody | null
  if (!body || !['situation', 'health', 'compare'].includes(body.mode) || body.aqi == null) {
    return NextResponse.json({ error: 'Invalid insight request' }, { status: 400 })
  }

  // rate limit per account (or IP for guests) — in-memory tier first, then the
  // optional deployment-wide Upstash window
  const session = await getSessionUser(req)
  const gate = await rateLimitGlobal(subjectKey(req, session?.uid, 'insights'), AI_LIMITS.insights)
  if (!gate.ok) {
    return NextResponse.json(
      { error: `Rate limit reached — try again in ~${gate.retryAfterSec}s.` },
      { status: 429, headers: rateLimitHeaders(gate) },
    )
  }

  // ownerUid (v4.11): when signed in, personalised results are OWNER-SCOPED
  // in the persisted store + RAG — family names in a health insight can never
  // be re-served to (or embedded for) another account.
  const result = await resolveInsight({ ...body, ownerUid: session?.uid ?? null })
  return NextResponse.json(result)
}

/** cheap GET used to render the provider chip without spending a model call */
export async function GET() {
  const info = aiProviderInfo()
  return NextResponse.json(
    { provider: info.provider, model: info.model, live: info.live },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
