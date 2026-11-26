import { NextResponse } from 'next/server'
import { aiProviderInfo, resolvedGeminiModel } from '@/lib/ai-provider'
import { cacheStats } from '@/lib/ai-cache'
import { AI_LIMITS } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

/**
 * API index + health snapshot. A one-glance answer to "is the AI layer
 * configured, which model is answering, and what is cached?" — without
 * spending a single model call.
 */
export async function GET() {
  const info = aiProviderInfo()
  const model = info.provider === 'gemini' ? (await resolvedGeminiModel()) || info.model : info.model
  return NextResponse.json(
    {
      name: 'AeroGuard API',
      version: '2.5.0',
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
    },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
