import { NextResponse } from 'next/server'
import { aiProviderInfo, resolvedGeminiModel } from '@/lib/ai-provider'
import { quotaStats } from '@/lib/ai-quota'
import { cacheStats } from '@/lib/ai-cache'
import { kvStats } from '@/lib/kv-cache'
import { redisStatus } from '@/lib/redis'
import { bindDataPlane } from '@/lib/data-store'
import { localAiStatus } from '@/lib/local-ai'

export const dynamic = 'force-dynamic'

/**
 * AI subsystem diagnostics — no secrets, no model calls.
 * Useful to verify (without opening server logs):
 *  - which provider is configured and which model negotiated
 *  - the on-device SLM tier state (model id, loaded?, queue depth)
 *  - whether Google's region block / a quota cooldown is currently active
 *  - how much traffic the governor has throttled vs served
 *  - backend cache state (memory tier + shared Redis tier + persistent DB tier)
 */
export async function GET() {
  const info = aiProviderInfo()
  const quota = quotaStats()

  let model = info.model
  if (info.provider === 'gemini' && info.live) {
    // resolvedGeminiModel may consult the (cached) ListModels discovery
    model = (await resolvedGeminiModel()) || info.model
  }

  // bind the data plane so the tier report reflects the REAL state even on
  // a fresh instance where no air-data request has run yet
  bindDataPlane()

  return NextResponse.json(
    {
      provider: info.provider,
      model: info.provider === 'gemini' ? model : info.model,
      live: info.live,
      governor: {
        running: quota.running,
        cooldownSec: quota.cooldownSec,
        regionBlockedSec: quota.regionBlockedSec,
        totalAcquired: quota.totalAcquired,
        totalThrottled: quota.totalThrottled,
      },
      cache: cacheStats(),
      dataCache: { ...kvStats(), redisConfig: redisStatus() },
      local: localAiStatus(),
      hints: {
        regionBlocked:
          quota.regionBlockedSec > 0
            ? 'Google rejected this host region ("User location is not supported"). Move the serverless function region to a supported one (e.g. Vercel Functions Region = Washington, D.C. iad1) or point GEMINI_BASE_URL at a compatible relay.'
            : null,
        cooldown: quota.cooldownSec > 0 ? `Quota cooling down for ~${quota.cooldownSec}s — NLP fallback is answering meanwhile.` : null,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
