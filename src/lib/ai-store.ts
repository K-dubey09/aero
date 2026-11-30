/**
 * Persistent AI output store — the Gemini quota shield.
 *
 * AI results (briefings, insights, first-turn chat answers) are written to the
 * SQLite AiCache table when generated and read back on every later request:
 *
 *   fresh entry       → served with ZERO model calls, even after a cold start
 *   provider failure  → last good copy served stale (flagged), never an error
 *   degraded (NLP)    → stored too, but only reused while the real provider is
 *                       still down — a healthy provider recomputes instead
 *
 * This is what makes "serve from the backend, not from the source" true for
 * the AI surface: one Gemini call per key per refresh period, everything else
 * reads our own database.
 */
import { db, ensureSchema } from './db'
import { aiProviderInfo } from './ai-provider'
import { quotaStats } from './ai-quota'
import { queueAiAnswerEmbed } from './rag'

export interface AiEnvelope {
  text: string
  degraded?: boolean
  model?: string
  ts: number
}

const FAIL_TTL_MS = 5 * 60_000 // failed lookups are re-attempted after this

// `_ttlMs` stays in the signature for call-site compatibility; freshness is
// enforced by CALLERS, which compare the returned `ts` against their own TTL.
export async function dbAiGet(key: string, _ttlMs: number): Promise<AiEnvelope | null> {
  try {
    await ensureSchema()
    const row = await db.aiCache.findUnique({ where: { key } })
    if (!row) return null
    const env = JSON.parse(row.payload) as AiEnvelope
    if (!env || typeof env.text !== 'string' || !env.text.trim()) return null
    return { ...env, ts: Date.parse(row.updatedAt) || 0 }
  } catch (err) {
    console.warn('[ai-store] read failed:', err instanceof Error ? err.message : err)
    return null
  }
}

export async function dbAiGetStale(key: string, staleMs: number): Promise<AiEnvelope | null> {
  try {
    await ensureSchema()
    const row = await db.aiCache.findUnique({ where: { key } })
    if (!row) return null
    const env = JSON.parse(row.payload) as AiEnvelope
    if (!env || typeof env.text !== 'string' || !env.text.trim()) return null
    const ts = Date.parse(row.updatedAt) || 0
    if (Date.now() - ts > staleMs) return null
    return { ...env, ts }
  } catch (err) {
    console.warn('[ai-store] stale read failed:', err instanceof Error ? err.message : err)
    return null
  }
}

export async function dbAiPut(key: string, text: string, opts: { degraded?: boolean; model?: string } = {}): Promise<void> {
  if (!text.trim()) return
  try {
    await ensureSchema()
    const payload = JSON.stringify({ text, degraded: opts.degraded ?? false, model: opts.model ?? '' } satisfies Omit<AiEnvelope, 'ts'>)
    const updatedAt = new Date().toISOString()
    await db.aiCache.upsert({
      where: { key },
      create: { key, payload, updatedAt },
      update: { payload, updatedAt },
    })
  } catch (err) {
    console.warn('[ai-store] write failed:', err instanceof Error ? err.message : err)
  }
}

/** Is the real model layer currently usable? (no config gap, no cooldown) */
export function providerHealthy(): boolean {
  const info = aiProviderInfo()
  if (info.provider === 'none') return false
  const q = quotaStats()
  return q.cooldownSec === 0 && q.regionBlockedSec === 0
}

let scopeCache: string | null = null

/**
 * Scope prefix for AI cache keys: provider + a one-way FNV fingerprint of the
 * configured key. Cached answers must correspond to the CURRENT provider
 * configuration — rotating a key or switching providers invalidates the AI
 * cache by design (the fingerprint is a hash, never the key itself).
 */
export function aiCacheScope(): string {
  if (scopeCache) return scopeCache
  const info = aiProviderInfo()
  let hint = ''
  if (info.provider !== 'none') {
    // GEMINI_API_KEY is the ONLY Gemini credential name the app reads (v4.11
    // canonicalisation — the GOOGLE_* aliases were retired so a deployment can
    // never resolve a key the dashboard does not show)
    const k = process.env.GEMINI_API_KEY ?? process.env.AI_API_KEY ?? process.env.OPENAI_API_KEY ?? ''
    let h = 0x811c9dc5
    for (let i = 0; i < k.length; i++) {
      h ^= k.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    hint = (h >>> 0).toString(36).slice(0, 8)
  }
  scopeCache = `${info.provider}:${hint}`
  return scopeCache
}

/**
 * Read path for persisted AI answers.
 *  - fresh copy → serve it
 *  - degraded copy while the provider is healthy → ignore (recompute)
 *  - degraded copy while the provider is down → serve it (better than nothing)
 */
export async function readAiEntry(
  key: string,
  ttlMs: number,
  staleMs: number,
): Promise<{ text: string; model?: string; source: 'db-fresh' | 'db-stale' | 'db-degraded' } | null> {
  const fresh = await dbAiGet(key, ttlMs)
  const usable = fresh ?? (await dbAiGetStale(key, staleMs))
  if (!usable) return null

  const degraded = usable.degraded === true
  if (degraded && providerHealthy()) return null

  return {
    text: usable.text,
    model: usable.model || undefined,
    source: degraded ? 'db-degraded' : fresh ? 'db-fresh' : 'db-stale',
  }
}

/** Write path — fresh model output lands here; failures remember the reason briefly.
 *  Every persisted answer ALSO feeds the RAG store (fire-and-forget embedding
 *  queue — the scheduler tick turns new/changed text into vectors).
 *  `ownerUid` marks answers that were personalised with the asking user's
 *  family data: their RAG chunk is scoped to that owner and is retrievable
 *  ONLY through the owner's authenticated context (v4.11 privacy invariant). */
export async function writeAiEntry(key: string, text: string, opts: { degraded?: boolean; model?: string; ownerUid?: string | null } = {}): Promise<void> {
  await dbAiPut(key, text, { degraded: opts.degraded, model: opts.model })
  queueAiAnswerEmbed(key, text, opts.ownerUid)
}

export { FAIL_TTL_MS }
