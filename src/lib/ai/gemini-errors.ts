/**
 * @module ai/gemini-errors
 * The typed Gemini failure taxonomy: per-model errors (unavailable model,
 * per-minute quota) versus FATAL, non-retryable failures (bad key, region
 * block, disabled API, billing, free-tier daily exhaustion). Fatal verdicts
 * are sticky for a few minutes so a bad configuration fails fast instead of
 * burning the candidate chain on every call; error text never echoes the API
 * key. Pure classification — no I/O.
 */

export class GeminiModelUnavailableError extends Error {}

/** Per-model quota exhausted (HTTP 429) — another candidate model may still answer. */
export class GeminiQuotaError extends Error {}

type FatalKind = 'auth' | 'geo' | 'disabled' | 'billing' | 'quota-day'

/**
 * Fatal, non-retryable Gemini failures: bad key, region block, disabled API,
 * project-level billing restriction, free-tier daily exhaustion. No candidate
 * model can fix these, so the caller must stop probing and surface a clear
 * remediation message instead.
 */
export class GeminiFatalError extends Error {
  constructor(readonly kind: FatalKind, message: string) {
    super(message)
    this.name = 'GeminiFatalError'
  }
}

/**
 * Fatal failures are sticky for a few minutes — a bad key or a region block
 * will not heal between two requests, and probing the full candidate chain on
 * every call would only burn latency and quota.
 */
const FATAL_TTL_MS = 10 * 60_000
let fatalFailure: { kind: FatalKind; message: string; at: number } | null = null

/** A success proves the earlier fatal verdict is stale — clear it (test hook uses resetFatalState). */
export function clearStickyFatal(): void {
  fatalFailure = null
}

/** Full fatal-state reset — part of __resetGeminiState (test hook). */
export function resetFatalState(): void {
  fatalFailure = null
}

/** Human-readable remediation for a fatal verdict — exported for tests. */
export function fatalMessage(kind: FatalKind): string {
  switch (kind) {
    case 'auth':
      return 'Gemini rejected the API key — verify GEMINI_API_KEY in the deployment environment variables, then redeploy.'
    case 'geo':
      return 'Gemini is not reachable from this server\'s region — deploy to a supported region (Vercel\'s default US region works, as does India).'
    case 'disabled':
      return 'The Generative Language API is not enabled for this key\'s Google project — enable it in Google AI Studio.'
    case 'billing':
      return 'Gemini requires billing to be enabled for this Google Cloud project.'
    case 'quota-day':
      return 'The Gemini free-tier daily quota is exhausted for this key — it resets at midnight Pacific Time; until then the built-in guidance answers, or add another provider (AI_API_KEY).'
  }
}

/**
 * Classify a Gemini HTTP failure (status + response detail):
 *   fatal-*  → do not try other models, surface remediation (sticky-cached)
 *   model    → this candidate is unusable, try the next one
 *   quota    → this candidate hit its per-model RPM, try the next one
 *   null     → transient/unknown, surface immediately
 *
 * 429 needs a careful split: per-minute RPM is TRANSIENT (cooldown and
 * retry), while free-tier per-day exhaustion (quotaId …PerDay… / FreeTier)
 * is project-wide — no candidate model can fix it, so it fails fast with a
 * truthful message instead of burning the whole candidate chain every call.
 */
function classifyGeminiFailure(
  status: number,
  detail: string,
): 'fatal-auth' | 'fatal-geo' | 'fatal-disabled' | 'fatal-billing' | 'fatal-quota-day' | 'model' | 'quota' | null {
  if (status === 401 || /API key not valid|API_KEY_INVALID|API key expired/i.test(detail)) return 'fatal-auth'
  if (/location is not supported|user location/i.test(detail)) return 'fatal-geo'
  if (/has not been used in project|or it is disabled|SERVICE_DISABLED/i.test(detail)) return 'fatal-disabled'
  if (status === 429) {
    // the quotaId field is the reliable signal — Google's message text says
    // "check your plan and billing details" even for plain free-tier daily
    // exhaustion, so message-word matching alone mislabels it as billing.
    // Matches both the JSON field form and the "quotaId: X" message form.
    const quotaId = (detail.match(/quotaId"?\s*[:=]\s*"?([A-Za-z0-9._/-]+)/i)?.[1] ?? '').toUpperCase()
    if (/PERDAY|FREETIER|DAILY/.test(quotaId)) return 'fatal-quota-day'
    if (/PERMINUTE/.test(quotaId)) return 'quota'
    if (/billing|CONSUMER_INVALID/i.test(detail) && !/retryDelay/i.test(detail)) return 'fatal-billing'
    return 'quota'
  }
  if (status === 403) return 'fatal-auth' // restricted / unauthorised key
  if (status === 404 || /not\s+found|not\s+supported|is not available|not accessible/i.test(detail)) return 'model'
  if ((status === 500 || status === 503) && /overload|temporarily|unavailable/i.test(detail)) return 'model'
  return null
}

/** Turn a failed HTTP response into the right typed error (caches fatal ones). */
export function typedGeminiFailure(status: number, detail: string): Error {
  const verdict = classifyGeminiFailure(status, detail)
  if (verdict === 'model') return new GeminiModelUnavailableError(detail || `model unavailable (${status})`)
  if (verdict === 'quota') return new GeminiQuotaError(detail || `quota exhausted (${status})`)
  if (verdict && verdict.startsWith('fatal-')) {
    const kind = verdict.slice(6) as FatalKind
    const message = `${fatalMessage(kind)} [${status}${detail ? `: ${detail.slice(0, 160)}` : ''}]`
    fatalFailure = { kind, message, at: Date.now() }
    return new GeminiFatalError(kind, message)
  }
  return new Error(`Gemini error ${status}${detail ? `: ${detail}` : ''}`)
}

/** A sticky fatal error short-circuits every Gemini call until it expires. */
export function assertNotStickyFatal(): void {
  if (fatalFailure && Date.now() - fatalFailure.at < FATAL_TTL_MS) {
    throw new GeminiFatalError(fatalFailure.kind, fatalFailure.message)
  }
}
