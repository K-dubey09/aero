/**
 * @module db/client
 * The Prisma client singleton for the resolved target: hosted libSQL/Turso
 * through the LibSQL adapter (permanent storage) or a file datasource, cached
 * on globalThis so dev hot-reloads never multiply connections. Also owns the
 * deployment-wide rate-limit tier — an ATOMIC fixed-window counter shared by
 * every serverless instance through the resolved database, registered as the
 * shared window store at module load — and dbTargetInfo, the /health view of
 * where data actually lives (including the per-deployment branch warning).
 */

import { PrismaClient } from '@prisma/client'
import { PrismaLibSQL } from '@prisma/adapter-libsql'
import { setSharedWindowStore, type SharedWindowStore } from '../rate-limit'
import { remoteCandidate, resolveDatabaseUrl, IS_SERVERLESS, type DbTarget } from './resolve'

export const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
  schemaReady: Promise<void> | undefined
  dbTarget: DbTarget | undefined
}
/** Where the data actually lives — surfaced by /health so storage problems are visible, not mysterious. */
export function dbTargetInfo(): DbTarget {
  if (!globalForPrisma.dbTarget) {
    const remote = remoteCandidate()
    if (remote) {
      let host = remote.url
      try { host = new URL(remote.url.replace(/^libsql:/i, 'https://')).host } catch { /* keep raw */ }
      // per-deployment branch databases (Vercel Turso integration branching)
      // are wiped on every redeploy — surface it with the EXACT fix instead of
      // losing data silently
      const warning = /^dpl-/i.test(host)
        ? 'per-deployment branch database — data will NOT survive redeploys. Fix: add TURSO_DATABASE_URL + TURSO_AUTH_TOKEN (pointing at your MAIN Turso database) in Vercel → Settings → Environment Variables, then redeploy — they replace the integration-injected per-deployment pair. Alternative: Vercel → Storage → Turso → point the Production environment at the main database.'
        : undefined
      globalForPrisma.dbTarget = { kind: 'turso-remote', host, envSource: remote.source, ...(warning ? { warning } : {}) }
    } else {
      globalForPrisma.dbTarget = {
        kind: IS_SERVERLESS ? 'file-ephemeral' : 'file-local',
        envSource: process.env.TURSO_DATABASE_URL?.startsWith('file:') ? 'TURSO_DATABASE_URL (file)' : 'auto-resolved',
      }
    }
  }
  return globalForPrisma.dbTarget
}

function createPrismaClient(): PrismaClient {
  const remote = remoteCandidate()
  if (remote) {
    try {
      const host = new URL(remote.url.replace(/^libsql:/i, 'https://')).host
      if (/^dpl-/i.test(host)) {
        console.error(
          `[db] the resolved database "${host}" is a PER-DEPLOYMENT BRANCH — all users, chats and caches ` +
          'are wiped on every redeploy. Fix (2 minutes): in Vercel → Settings → Environment Variables add\n' +
          '       TURSO_DATABASE_URL  = your MAIN Turso database URL   (libsql://… — from the Turso dashboard, NOT a dpl-* branch)\n' +
          '       TURSO_AUTH_TOKEN    = a token for that main database (turso db tokens create <db>)\n' +
          '     then redeploy — this canonical pair is the only one the app reads, so storage becomes permanent.\n' +
          '     (Alternative: Vercel → Storage → your Turso store → set the Production environment to the main database.)',
        )
      }
    } catch { /* host parse — the /health probe still reports it */ }
    // Hosted Turso (libSQL) — family data and the backend caches survive
    // cold starts, new instances and redeploys.
    return new PrismaClient({ adapter: new PrismaLibSQL({ url: remote.url, authToken: remote.token }) })
  }
  return new PrismaClient({ datasourceUrl: resolveDatabaseUrl() })
}

export const db = globalForPrisma.prisma ?? createPrismaClient()

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db

/**
 * Deployment-wide rate-limit tier — an ATOMIC fixed-window counter shared by
 * every serverless instance through the resolved database (Turso/libSQL or
 * local SQLite). One statement per allowed request: INSERT … ON CONFLICT …
 * DO UPDATE … RETURNING (SQLite ≥ 3.35 / libSQL) keeps the count correct
 * under concurrent instances without read-modify-write races. Old windows
 * are swept opportunistically so the table stays tiny.
 */
let rlSweptAt = 0
let rlTableReady = false
async function rlEnsureTable(): Promise<void> {
  if (rlTableReady) return
  await db.$executeRawUnsafe(
    `CREATE TABLE IF NOT EXISTS "DataCache" (
       "key"       TEXT NOT NULL PRIMARY KEY,
       "payload"   TEXT NOT NULL,
       "updatedAt" TEXT NOT NULL,
       "hash"      TEXT
     )`,
  )
  rlTableReady = true
}
const sharedWindowStore: SharedWindowStore = {
  async hit(key, windowMs) {
    const nowIso = new Date().toISOString()
    const upsert = () =>
      db.$queryRawUnsafe<Array<{ payload: string }>>(
        `INSERT INTO "DataCache" ("key", "payload", "updatedAt")
         VALUES (?, '1', ?)
         ON CONFLICT("key") DO UPDATE SET
           "payload"   = CAST("DataCache"."payload" AS INTEGER) + 1,
           "updatedAt" = excluded."updatedAt"
         RETURNING "payload"`,
        key,
        nowIso,
      ) as Promise<Array<{ payload: string }>>
    let rows: Array<{ payload: string }>
    try {
      rows = await upsert()
    } catch {
      // fresh database where ensureSchema() has not run yet — self-heal once
      await rlEnsureTable()
      rows = await upsert()
    }
    const count = Number(rows?.[0]?.payload ?? 1)
    // opportunistic sweep — at most once a minute, delete stale windows only
    if (Date.now() - rlSweptAt > 60_000) {
      rlSweptAt = Date.now()
      const cutoff = new Date(Date.now() - 2 * Math.max(windowMs, 60_000)).toISOString()
      await db
        .$executeRawUnsafe(`DELETE FROM "DataCache" WHERE "key" LIKE 'aero:rl:%' AND "updatedAt" < ?`, cutoff)
        .catch(() => undefined)
    }
    return { count: Number.isFinite(count) ? count : 1 }
  },
}
try {
  setSharedWindowStore(sharedWindowStore)
} catch {
  /* registration is best-effort — the in-memory tier still guards */
}
