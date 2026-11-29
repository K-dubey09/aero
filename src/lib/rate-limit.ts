/**
 * Two-tier rate limiter for the AI endpoints.
 *
 * Tier 1 — in-memory sliding window (per instance, zero infrastructure):
 * stops a runaway client instantly and short-circuits the network tier.
 *
 * Tier 2 — Upstash Redis fixed window (opt-in): when UPSTASH_REDIS_REST_URL
 * + UPSTASH_REDIS_REST_TOKEN are set, the same budget is enforced globally
 * across every serverless instance (one INCR + one EXPIRE call per allowed
 * request — ~2 commands inside the free tier's daily allowance). Signed-in
 * users are keyed by their account id, guests by IP, so a shared office NAT
 * can't lock everyone out once someone signs in.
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

/** Authentication budgets — enforced through the SHARED tiers so a brute-force
 *  burst cannot hop between serverless instances (each instance's private
 *  memory Map no longer decides alone). */
export const AUTH_LIMITS = {
  login: { limit: 8, windowMs: 5 * 60_000 } as LimitConfig,     // matches the historical per-instance budget
  register: { limit: 5, windowMs: 5 * 60_000 } as LimitConfig,  // account creation is even rarer
  password: { limit: 6, windowMs: 5 * 60_000 } as LimitConfig,  // password change / re-auth path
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

/* ------------------------------------------------------- shared-store tier (Turso/libSQL) */

/**
 * A deployment-wide fixed-window store, injected by db.ts so THIS module
 * stays dependency-free and unit-testable. `hit()` must be ATOMIC (one
 * statement) and return the new count for that window, or null when the
 * store is unavailable — a store outage must never turn the limiter into a
 * hard outage; the per-instance tier still guards.
 */
export interface SharedWindowStore {
  hit(key: string, windowMs: number): Promise<{ count: number } | null>
}

const g = globalThis as unknown as { aeroSharedWindowStore?: SharedWindowStore }

/** Called once by db.ts (and by tests) to install the deployment-wide tier. */
export function setSharedWindowStore(store: SharedWindowStore): void {
  g.aeroSharedWindowStore = store
}

function sharedWindowStore(): SharedWindowStore | null {
  return g.aeroSharedWindowStore ?? null
}

/* ------------------------------------------------------- global Redis tier */

/** Upstash REST credentials — set both for a deployment-wide shared limit. */
function upstashConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  return url && token ? { url: url.replace(/\/+$/, ''), token } : null
}

async function upstashPipeline(commands: unknown[][]): Promise<Array<{ result?: unknown; error?: string }> | null> {
  const cfg = upstashConfig()
  if (!cfg) return null
  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(2500), // the limiter must never stall a request
    })
    if (!res.ok) return null
    return (await res.json()) as Array<{ result?: unknown; error?: string }>
  } catch {
    return null // Redis unavailable — fail open to the in-memory tier
  }
}

/**
 * Full three-tier check: in-memory first (instant reject), then the
 * deployment-wide Turso/libSQL fixed window (atomic INSERT … ON CONFLICT …
 * RETURNING — counters are SHARED across every serverless instance), then
 * the opt-in Upstash window when configured. A store hiccup fails OPEN —
 * protection must never become an outage; the per-instance tier still guards.
 */
export async function rateLimitGlobal(subject: string, config: LimitConfig): Promise<RateLimitResult> {
  // tier 1 — this instance's sliding window
  const local = rateLimit(subject, config)
  if (!local.ok) return local

  const windowIndex = Math.floor(Date.now() / config.windowMs)
  const windowEndMs = (windowIndex + 1) * config.windowMs

  // tier 2 — shared database window (always on when the DB tier is installed)
  const store = sharedWindowStore()
  if (store) {
    try {
      const res = await store.hit(`aero:rl:${subject}:${windowIndex}`, config.windowMs)
      if (res) {
        const remaining = Math.max(0, config.limit - res.count)
        if (res.count > config.limit) {
          return {
            ok: false,
            limit: config.limit,
            remaining: 0,
            retryAfterSec: Math.max(1, Math.ceil((windowEndMs - Date.now()) / 1000)),
          }
        }
        return { ok: true, limit: config.limit, remaining, retryAfterSec: 0 }
      }
    } catch {
      /* DB tier unavailable — fall through to the next tier */
    }
  }

  // tier 3 — opt-in Upstash global window
  const cfg = upstashConfig()
  if (!cfg) return local

  const redisKey = `aero:rl:${subject}:${windowIndex}`

  const replies = await upstashPipeline([
    ['INCR', redisKey],
    ['EXPIRE', redisKey, Math.ceil(config.windowMs / 1000)],
  ])
  if (!replies) return local // Redis unreachable — in-memory verdict stands

  const count = Number(replies[0]?.result ?? 1)
  const remaining = Math.max(0, config.limit - count)
  if (count > config.limit) {
    return {
      ok: false,
      limit: config.limit,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil((windowEndMs - Date.now()) / 1000)),
    }
  }
  return { ok: true, limit: config.limit, remaining, retryAfterSec: 0 }
}
