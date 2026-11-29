/**
 * Outbound Gemini traffic governor.
 *
 * Free-tier Gemini keys allow only a handful of requests per minute, and one
 * busy page used to fire every AI card at once — exhausting the quota in
 * seconds. This module sits between the app and the Gemini REST endpoint and
 * enforces a single, process-wide policy:
 *
 *  - SERIALISED CALLS: one request in flight; a configurable minimum gap
 *    between call starts (default 2.5 s) so bursts never hit the API together.
 *  - 429 COOLDOWN: when Google answers 429, the recommended retry delay is
 *    parsed from the error body and every later caller fails FAST (an
 *    exception before any network I/O) until the cooldown expires. Fallback
 *    content answers instantly instead of burning more quota.
 *  - GEO-BLOCK AWARENESS: Google rejects some regions outright ("User
 *    location is not supported"). That is remembered briefly so we stop
 *    hammering an endpoint that will never answer from this host.
 *
 * Pure helpers are exported separately for unit tests.
 */

const MIN_GAP_MS_DEFAULT = 2_500
const COOLDOWN_DEFAULT_MS = 45_000
const COOLDOWN_MAX_MS = 10 * 60_000
/** After a geo-block, wait this long before probing the endpoint again. */
const REGION_RETRY_MS = 15 * 60_000

/* ------------------------------------------------------------ pure helpers */

/** Parse Google's `retryDelay` (e.g. "27s", "1.5s", "2m", plain seconds) from a 429 body. */
export function parseRetryDelayMs(body: string): number | null {
  if (!body) return null
  try {
    const json = JSON.parse(body) as {
      error?: { details?: Array<{ '@type'?: string; retryDelay?: string }> }
    }
    const details = json.error?.details ?? []
    for (const d of details) {
      const rd = typeof d?.retryDelay === 'string' ? d.retryDelay : null
      if (rd) {
        const m = rd.match(/^([\d.]+)(ms|s|m|h)?$/i)
        if (m) {
          const n = Number(m[1])
          const unit = (m[2] ?? 's').toLowerCase()
          if (!Number.isFinite(n) || n <= 0) continue
          if (unit === 'ms') return n
          if (unit === 's') return n * 1000
          if (unit === 'm') return n * 60_000
          if (unit === 'h') return n * 3_600_000
        }
      }
    }
  } catch {
    // body was not JSON — fall through to regex
  }
  const loose = body.match(/retryDelay"?\s*[:=]\s*"([\d.]+)(ms|s|m|h)"/i)
  if (loose) {
    const n = Number(loose[1])
    const unit = loose[2].toLowerCase()
    if (Number.isFinite(n) && n > 0) {
      if (unit === 'ms') return n
      if (unit === 's') return n * 1000
      if (unit === 'm') return n * 60_000
      return n * 3_600_000
    }
  }
  return null
}

/** Is this Gemini error the well-known region rejection? */
export function isRegionBlockedError(status: number, body: string): boolean {
  if (status !== 400) return false
  return /user location is not supported|location is not supported for the api use/i.test(body)
}

/** Cooldown plan: how long to wait after a 429 (honouring Google's hint, capped). */
export function planCooldown(retryHintMs: number | null, _now = Date.now()): number {
  const base = retryHintMs ?? COOLDOWN_DEFAULT_MS
  const jitter = Math.round(Math.random() * 1_500)
  const planned = Math.min(base + jitter, COOLDOWN_MAX_MS)
  return Math.max(1_000, planned) | 0
}

/* ------------------------------------------------------------ runtime state */

interface QuotaState {
  running: number
  nextStartAt: number
  cooldownUntil: number
  regionBlockedUntil: number
  totalAcquired: number
  totalThrottled: number
  last429At: number | null
  lastRegionBlockAt: number | null
}

const g = globalThis as typeof globalThis & { __aeroQuota?: QuotaState }
const state: QuotaState =
  g.__aeroQuota ??
  (g.__aeroQuota = {
    running: 0,
    nextStartAt: 0,
    cooldownUntil: 0,
    regionBlockedUntil: 0,
    totalAcquired: 0,
    totalThrottled: 0,
    last429At: null,
    lastRegionBlockAt: null,
  })

const minGapMs = (): number => {
  const raw = Number(process.env.GEMINI_MIN_GAP_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : MIN_GAP_MS_DEFAULT
}

export class GeminiThrottledError extends Error {
  readonly retryAfterSec: number
  constructor(retryAfterSec: number) {
    super(`Gemini quota cooling down — retry in ~${retryAfterSec}s`)
    this.name = 'GeminiThrottledError'
    this.retryAfterSec = retryAfterSec
  }
}

export class GeminiRegionBlockedError extends Error {
  constructor() {
    super('Gemini API is not reachable from this server region ("User location is not supported")')
    this.name = 'GeminiRegionBlockedError'
  }
}

/**
 * Reserve the next Gemini call slot. Resolves when the caller may start the
 * network request; rejects instantly (no network touched) while cooling down
 * or region-blocked. Always paired with `releaseGeminiSlot()` in `finally`.
 */
export async function acquireGeminiSlot(): Promise<void> {
  const now = Date.now()

  if (now < state.regionBlockedUntil) {
    state.totalThrottled++
    throw new GeminiRegionBlockedError()
  }
  if (now < state.cooldownUntil) {
    state.totalThrottled++
    throw new GeminiThrottledError(Math.ceil((state.cooldownUntil - now) / 1000))
  }

  // serialise: wait for the previous call's slot plus the minimum gap
  const start = Math.max(state.nextStartAt, now)
  const wait = start - now
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  state.nextStartAt = Date.now() + minGapMs()
  state.running++
  state.totalAcquired++
}

/** Mark the slot finished. Must run exactly once per acquired slot. */
export function releaseGeminiSlot(): void {
  state.running = Math.max(0, state.running - 1)
}

/** Feed a failed Gemini response into the governor (429 / geo-block). */
export function reportGeminiFailure(status: number, body: string): void {
  const now = Date.now()
  if (status === 429) {
    const hint = parseRetryDelayMs(body)
    state.cooldownUntil = now + planCooldown(hint, now)
    state.last429At = now
  } else if (isRegionBlockedError(status, body)) {
    state.regionBlockedUntil = now + REGION_RETRY_MS
    state.lastRegionBlockAt = now
  }
}

/** A success clears transient throttling state (but not geo-blocks). */
export function reportGeminiSuccess(): void {
  state.cooldownUntil = 0
}

/** Diagnostics snapshot — never contains secrets. */
export function quotaStats(): {
  running: number
  cooldownSec: number
  regionBlockedSec: number
  totalAcquired: number
  totalThrottled: number
  last429At: number | null
  lastRegionBlockAt: number | null
} {
  const now = Date.now()
  return {
    running: state.running,
    cooldownSec: Math.max(0, Math.ceil((state.cooldownUntil - now) / 1000)),
    regionBlockedSec: Math.max(0, Math.ceil((state.regionBlockedUntil - now) / 1000)),
    totalAcquired: state.totalAcquired,
    totalThrottled: state.totalThrottled,
    last429At: state.last429At,
    lastRegionBlockAt: state.lastRegionBlockAt,
  }
}

/** Test hook. */
export function __resetQuota(): void {
  state.running = 0
  state.nextStartAt = 0
  state.cooldownUntil = 0
  state.regionBlockedUntil = 0
  state.totalAcquired = 0
  state.totalThrottled = 0
  state.last429At = null
  state.lastRegionBlockAt = null
}
