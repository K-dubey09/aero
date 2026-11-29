/**
 * @module agent/memory
 * Persisted per-subject conversation memory (DataCache KV — survives cold
 * starts and redeploys on Turso): trimMemory validates and caps the thread,
 * loadAgentMemory/saveAgentMemory read and upsert it per AgentSubject.
 * Best-effort by design — a DB hiccup degrades to an empty memory, never a
 * failed answer.
 */

import { db, ensureSchema } from '../db'
import type { AgentSubject, AgentTurn } from './types'

const MEMORY_MAX_TURNS = 8
const MEMORY_STALE_MS = 7 * 24 * 60 * 60_000

/**
 * Pure + exported for tests: keep only valid turns, newest last, capped to
 * MEMORY_MAX_TURNS (4 full exchanges) — the model sees the thread, not the
 * archive.
 */
export function trimMemory(turns: unknown, max = MEMORY_MAX_TURNS): AgentTurn[] {
  if (!Array.isArray(turns)) return []
  return (turns as unknown[])
    .filter(
      (t): t is AgentTurn =>
        Boolean(t) &&
        typeof t === 'object' &&
        ((t as AgentTurn).role === 'user' || (t as AgentTurn).role === 'assistant') &&
        typeof (t as AgentTurn).content === 'string' &&
        Boolean((t as AgentTurn).content?.trim()),
    )
    .slice(-max)
}

export function memoryKey(subject: AgentSubject): string {
  return `agent:mem:${subject.kind}:${subject.id}`
}

/**
 * Persisted per-subject conversation memory (DataCache KV — survives cold
 * starts and redeploys on Turso). The old Telegram bot kept history in a
 * process-local Map, which silently forgot every follow-up on a serverless
 * recycle; this is the durable replacement.
 */
export async function loadAgentMemory(subject: AgentSubject): Promise<AgentTurn[]> {
  try {
    await ensureSchema()
    const row = await db.dataCache.findUnique({ where: { key: memoryKey(subject) } })
    if (!row) return []
    if (Date.now() - Date.parse(row.updatedAt) > MEMORY_STALE_MS) return [] // stale — start fresh
    const parsed = JSON.parse(row.payload) as { turns?: unknown }
    return trimMemory(parsed?.turns)
  } catch {
    return [] // memory is an enhancement — never a blocker
  }
}

export async function saveAgentMemory(subject: AgentSubject, turns: AgentTurn[]): Promise<void> {
  try {
    await ensureSchema()
    const trimmed = trimMemory(turns)
    if (!trimmed.length) return
    await db.dataCache.upsert({
      where: { key: memoryKey(subject) },
      create: { key: memoryKey(subject), payload: JSON.stringify({ turns: trimmed }), updatedAt: new Date().toISOString() },
      update: { payload: JSON.stringify({ turns: trimmed }), updatedAt: new Date().toISOString() },
    })
  } catch {
    /* best-effort persistence */
  }
}
