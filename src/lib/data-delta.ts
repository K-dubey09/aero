/**
 * @module data-delta
 * Delta writes for the DataCache table — "update only what changed".
 *
 * The naive cache write is an unconditional upsert: every background refresh
 * rewrites every row even when the payload is byte-identical, costing a
 * network round trip to Turso per key per refresh for nothing. This module
 * replaces that with ONE atomic statement:
 *
 *   INSERT … ON CONFLICT(key) DO UPDATE … WHERE excluded."hash" != "hash"
 *   RETURNING "key"
 *
 * - the SHA-256 of the payload is stored alongside it, so "did this change?"
 *   is decided INSIDE the database in a single race-free statement
 * - no row returned ⇒ the payload was identical ⇒ nothing was written and
 *   the RAG re-embed trigger is skipped (embeddings only follow real change)
 * - legacy rows written before v4.9 carry hash NULL — the `IS NULL` guard
 *   makes them upgrade on their next real write instead of sticking forever
 *
 * Pure and dependency-free: tests inject a one-method DB double.
 */

import { createHash } from 'crypto'

/** Stable content hash of a cache payload — the delta discriminator. */
export function dataCacheHash(payload: string): string {
  return createHash('sha256').update(payload).digest('hex')
}

export const DATA_CACHE_UPSERT_SQL =
  `INSERT INTO "DataCache" ("key", "payload", "updatedAt", "hash")
   VALUES (?, ?, ?, ?)
   ON CONFLICT("key") DO UPDATE SET
     "payload"   = "excluded"."payload",
     "updatedAt" = "excluded"."updatedAt",
     "hash"      = "excluded"."hash"
   WHERE "DataCache"."hash" IS NULL
      OR "excluded"."hash" != "DataCache"."hash"
   RETURNING "key"`

/** Minimal DB surface the upsert needs (satisfied by PrismaClient and tests). */
export interface DeltaDb {
  $queryRawUnsafe(sql: string, ...params: unknown[]): Promise<unknown[]>
}

export interface DeltaWriteResult {
  /** true when the row actually changed (inserted or payload differs) */
  changed: boolean
}

/**
 * Atomic delta upsert of one DataCache row. Returns changed:false when the
 * stored payload is byte-identical (nothing written). Failures propagate to
 * the caller — kv-cache's dbPut wrapper decides the fail-soft policy, the
 * same as every other DB write on the read path.
 */
export async function deltaUpsertDataCache(
  io: DeltaDb,
  key: string,
  payload: string,
  updatedAtIso: string,
  hash: string,
): Promise<DeltaWriteResult> {
  const rows = await io.$queryRawUnsafe(DATA_CACHE_UPSERT_SQL, key, payload, updatedAtIso, hash)
  return { changed: Array.isArray(rows) && rows.length > 0 }
}
