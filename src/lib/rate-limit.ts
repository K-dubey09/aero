/**
 * Lightweight in-memory rate limiter (sliding window) for the AI endpoints.
 *
 * Scope: per serverless instance / process — good enough to stop a runaway
 * client or a scripted hammer from burning through the AI quota. Signed-in
 * users are keyed by their account id, guests by IP, so a shared office NAT
 * can't lock everyone out once someone signs in.
 *
 * For a global cross-instance limit, front the deployment with Vercel
 * WAF / Upstash Redis — this layer intentionally needs zero infrastructure.
 */

interface LimitConfig {
  limit: number
  windowMs: number
}

/** Per-endpoint budgets (per user/IP). */
export const AI_LIMITS = {
  chat: { limit: 12, windowMs: 5 * 60_000 } as LimitConfig,     // ~2.4 msgs/min sustained
  briefing: { limit: 24, windowMs: 5 * 60_000 } as LimitConfig, // briefings are cached 60 min anyway
  insights: { limit: 30, windowMs: 5 * 60_000 } as LimitConfig, // insights cached 30 min
  asr: { limit: 10, windowMs: 5 * 60_000 } as LimitConfig,      // voice notes are expensive
} as const

export type AiLimitName = keyof typeof AI_LIMITS

const buckets = new Map<string, number[]>()
const MAX_KEYS = 2000

export interface RateLimitResult {
  ok: boolean
  limit: number
  remaining: number
  /** seconds until the oldest hit leaves the window (for Retry-After) */
  retryAfterSec: number
}

export function rateLimit(key: string, config: LimitConfig): RateLimitResult {
  const { limit, windowMs } = config
  const now = Date.now()
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < windowMs)

  if (hits.length >= limit) {
    buckets.set(key, hits)
    const retryAfterMs = windowMs - (now - hits[0])
    return { ok: false, limit, remaining: 0, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)) }
  }

  hits.push(now)
  buckets.set(key, hits)

  // opportunistic cleanup so the map can't grow forever
  if (buckets.size > MAX_KEYS) {
    let dropped = 0
    for (const [k, v] of buckets) {
      if (v.every((t) => now - t >= windowMs)) {
        buckets.delete(k)
        dropped++
      }
      if (dropped >= 200) break
    }
    if (buckets.size > MAX_KEYS && dropped === 0) {
      // all keys are active (stress test) — drop the oldest half defensively
      const keys = [...buckets.keys()].slice(0, MAX_KEYS / 2)
      for (const k of keys) buckets.delete(k)
    }
  }

  return { ok: true, limit, remaining: limit - hits.length, retryAfterSec: 0 }
}

/** First public IP from proxy headers, falling back to a stable alias. */
export function clientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for')
  if (xff) {
    const first = xff.split(',')[0]?.trim()
    if (first) return first
  }
  return req.headers.get('x-real-ip') ?? req.headers.get('cf-connecting-ip') ?? 'anon'
}

/**
 * Subject for the limiter: the signed-in account id when present, else the IP.
 * `sessionId` comes from the route's own getSessionUser call (kept as a plain
 * string here so this module stays dependency-free and testable).
 */
export function subjectKey(req: Request, sessionId?: string | null, scope: AiLimitName | string = 'global'): string {
  const who = sessionId ? `u:${sessionId}` : `ip:${clientIp(req)}`
  return `${scope}:${who}`
}

export function rateLimitHeaders(r: RateLimitResult): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(r.limit),
    'X-RateLimit-Remaining': String(r.remaining),
    ...(r.ok ? {} : { 'Retry-After': String(r.retryAfterSec) }),
  }
}
