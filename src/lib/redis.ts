/**
 * @module redis
 * The shared, SDK-free Upstash Redis REST client — the L2 tier of the data
 * plane (v4.9).
 *
 * WHY IT EXISTS: process memory (L1) dies with every serverless instance and
 * is never shared across instances; the Turso database (L3) is permanent but
 * a network round-trip away. Upstash Redis sits between them as the
 * pre-calculated, deployment-wide cache: one SET from whichever instance
 * fetched/calculated the data, every other instance (and every cold start)
 * reads it back in ~1-2 ms without touching the upstream APIs again.
 *
 * Behaviour contract (mirrors the kv-cache fail-soft rules):
 *   - UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (the exact names the
 *     Vercel x Upstash integration injects) — when either is missing the
 *     client is DISABLED: every call is a silent no-op and the deployment
 *     runs on the L1+L3 tiers exactly as before v4.9.
 *   - Every command is time-boxed (2.5 s) and every failure is fail-soft:
 *     callers get `null`/`false` and the next tier answers instead. Redis
 *     being down must never turn into an outage — it only costs speed.
 *   - One warn per state transition (configured→broken, broken→ok), so a
 *     dead Redis is visible in logs and /api/ai-status without log spam.
 *
 * Pure command layer — no payload interpretation, no JSON envelope logic
 * (that belongs to kv-cache / user-cache). Unit tests inject a fake global
 * fetch; __resetRedisForTests restores pristine state between tests.
 */

const CMD_TIMEOUT_MS = 2_500

export interface RedisStatus {
  /** both env vars present — the tier is part of the deployment */
  configured: boolean
  /** last command succeeded (or nothing tried yet while configured) */
  ok: boolean
  /** seconds since the last failure, undefined when none */
  lastError?: string
}

interface RedisGlobal {
  warnedBroken: boolean
  warnedDisabled: boolean
  lastError?: string
  lastOk: boolean
}

const g = globalThis as unknown as { __aeroRedis?: RedisGlobal }

function state(): RedisGlobal {
  if (!g.__aeroRedis) g.__aeroRedis = { warnedBroken: false, warnedDisabled: false, lastOk: true }
  return g.__aeroRedis
}

/** Upstash REST credentials — the Vercel integration injects exactly these names. */
function config(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim()
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
  if (!url || !token) return null
  return { url: url.replace(/\/+$/, ''), token }
}

export function redisConfigured(): boolean {
  return config() != null
}

/** Structured status for /api/ai-status and /health — never contains secrets. */
export function redisStatus(): RedisStatus {
  const cfg = config()
  const s = state()
  return {
    configured: cfg != null,
    ok: s.lastOk,
    ...(s.lastError ? { lastError: s.lastError } : {}),
  }
}

function noteFailure(err: unknown): null {
  const s = state()
  const message = err instanceof Error ? err.message : String(err)
  if (s.lastOk || !s.warnedBroken) {
    console.warn('[redis] tier unavailable — failing soft to the database tier:', message)
    s.warnedBroken = true
  }
  s.lastOk = false
  s.lastError = message
  return null
}

function noteOk(): void {
  const s = state()
  s.lastOk = true
  s.lastError = undefined
  s.warnedBroken = false
}

function noteDisabled(): void {
  const s = state()
  if (!s.warnedDisabled) {
    console.warn('[redis] UPSTASH_REDIS_REST_URL/TOKEN not set — L2 shared cache disabled; running on memory + database tiers')
    s.warnedDisabled = true
  }
}

type Result = { result?: unknown; error?: string }

/**
 * Runs commands through the Upstash REST pipeline endpoint (one round trip,
 * uniform path for every command shape). Returns null when the tier is
 * disabled or unreachable — callers decide how to degrade.
 */
export async function redisPipeline(commands: unknown[][]): Promise<Result[] | null> {
  const cfg = config()
  if (!cfg) {
    noteDisabled()
    return null
  }
  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(CMD_TIMEOUT_MS),
    })
    if (!res.ok) return noteFailure(new Error(`HTTP ${res.status}`))
    const body = (await res.json()) as unknown
    if (!Array.isArray(body)) return noteFailure(new Error('unexpected pipeline response'))
    noteOk()
    return body as Result[]
  } catch (err) {
    return noteFailure(err)
  }
}

/** GET one string value — null on miss, disabled tier or failure. */
export async function redisGet(key: string): Promise<string | null> {
  const replies = await redisPipeline([['GET', key]])
  const first = replies?.[0]
  if (!first || first.error) return null
  const v = first.result
  return typeof v === 'string' ? v : null
}

/**
 * SET with an optional EXPIRE — one atomic round trip. Returns false only
 * when the tier is disabled/unreachable (a miss never throws).
 */
export async function redisSet(key: string, value: string, ttlSec?: number): Promise<boolean> {
  const cmd: unknown[] = ['SET', key, value]
  if (ttlSec && Number.isFinite(ttlSec) && ttlSec > 0) cmd.push('EX', Math.round(ttlSec))
  const replies = await redisPipeline([cmd])
  return !!(replies && replies[0] && !replies[0].error)
}

/** DEL one key (used by user-cache invalidation). */
export async function redisDel(key: string): Promise<boolean> {
  const replies = await redisPipeline([['DEL', key]])
  return !!(replies && replies[0] && !replies[0].error)
}

/** Connectivity probe used by ops checks and tests. */
export async function redisPing(): Promise<boolean> {
  const replies = await redisPipeline([['PING']])
  return replies?.[0]?.result === 'PONG'
}

/** Test hook — clears the warn-once state so each test starts pristine. */
export function __resetRedisForTests(): void {
  g.__aeroRedis = undefined
}
