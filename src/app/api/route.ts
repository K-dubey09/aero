import { NextResponse } from 'next/server'
import { APP_VERSION } from '@/lib/app-version'
import { aiProviderInfo, resolvedGeminiModel } from '@/lib/ai-provider'
import { cacheStats } from '@/lib/ai-cache'
import { AI_LIMITS } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

/**
 * API index + health snapshot. A one-glance answer to "is the AI layer
 * configured, which model is answering, and what is cached?" — without
 * spending a single model call. For the full ops picture (database, built-in
 * scheduler jobs, IST schedule) see /health.
 */
export async function GET() {
  const info = aiProviderInfo()
  const model = info.provider === 'gemini' ? (await resolvedGeminiModel()) || info.model : info.model
  return NextResponse.json(
    {
      name: 'AeroGuard API',
      version: APP_VERSION,
      status: 'ok',
      ai: {
        provider: info.provider,
        model,
        live: info.live,
        /** the exact env var that enables native Gemini support */
        envVar: 'GEMINI_API_KEY',
      },
      cache: cacheStats(),
      rateLimits: Object.fromEntries(Object.entries(AI_LIMITS).map(([k, v]) => [k, `${v.limit}/5min`])),
      ops: {
        health: '/health (public status + self-scheduling tick)',
        schedulerTick: '/api/cron/tick (Authorization: Bearer $CRON_SECRET or ?key=)',
        aiStatus: '/api/ai-status',
      },
    },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
