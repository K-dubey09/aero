import path from 'path'
import { existsSync, mkdirSync } from 'fs'
import { PrismaClient } from '@prisma/client'
import { PrismaLibSQL } from '@prisma/adapter-libsql'
import { setSharedWindowStore, type SharedWindowStore } from './rate-limit'

/**
 * Resolves the database location without requiring a correct .env file:
 * - a HOSTED database always wins: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (the
 *   Vercel x Turso integration names), the older LIBSQL_URL / LIBSQL_AUTH_TOKEN,
 *   or a remote-shaped DATABASE_URL — the app picks a hosted database up with
 *   ZERO configuration the moment the integration is connected. A file:-style
 *   DATABASE_URL is IGNORED whenever a remote URL exists (a stray local path
 *   must never silently downgrade storage to something ephemeral — that was
 *   the "all users vanish after every deploy" bug).
 * - serverless platforms (Vercel / Netlify / Lambda): only /tmp is writable
 *   and the repo's db/custom.db is not bundled into the lambda, so without a
 *   hosted database the client falls back to a writable temp file (data lives
 *   only for the warm instance) — loudly logged and reported by /health as
 *   kind "file-ephemeral" so the situation is never silent.
 * - otherwise locates the bundled db file across every plausible base
 *   directory, because the cwd differs between `next dev`, `next start`, the
 *   standalone server and its worker processes.
 *
 * dbTargetInfo() exposes the resolved target for /health (kind + host +
 * which env var won) and db write-probes prove persistence end to end.
 */

/**
 * Every accepted spelling of the database URL, in RESOLUTION priority order:
 * the winning remote URL first (DATABASE_URL override > TURSO_* > LIBSQL_*),
 * then any file: candidates. A file:-style DATABASE_URL must never silently
 * downgrade a deployment with a working hosted database to an ephemeral
 * local file (the "all users vanish after a deploy" class of bug).
 */
export function databaseUrlCandidates(): string[] {
  const remote = remoteCandidate()?.url
  const files = [
    process.env.DATABASE_URL,
    process.env.TURSO_DATABASE_URL,
    process.env.LIBSQL_URL,
  ].filter((u): u is string => Boolean(u && u.trim() && u.startsWith('file:')))
  return [...(remote ? [remote] : []), ...files]
}

/** Same for the auth token that unlocks a hosted libSQL/Turso database. */
function authTokenCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    env.DATABASE_AUTH_TOKEN,
    env.TURSO_AUTH_TOKEN,
    env.LIBSQL_AUTH_TOKEN,
  ].filter((t): t is string => Boolean(t && t.trim()))
}

const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

function resolveDatabaseUrl(): string {
  // 1. a hosted database ALWAYS wins — prefer the integration names (TURSO_*,
  //    LIBSQL_*), then a remote-shaped DATABASE_URL. A file:-style
  //    DATABASE_URL is only considered when no remote URL exists at all.
  const remote = remoteCandidate()
  if (remote) return remote.url

  const explicit = databaseUrlCandidates().find((u) => u.startsWith('file:'))
  if (explicit) {
    const filePath = explicit.slice(5)
    if (existsSync(path.dirname(filePath))) return explicit
    console.warn(
      `[db] database URL points into a missing directory ("${explicit}") — ` +
      'ignoring it and auto-resolving the SQLite location instead.',
    )
  }

  if (IS_SERVERLESS) {
    console.error(
      '[db] NO hosted database configured — falling back to an EPHEMERAL /tmp ' +
      'SQLite file. Users, chats and caches will be LOST on every redeploy/cold start. ' +
      'Set TURSO_DATABASE_URL + TURSO_AUTH_TOKEN (Vercel Turso integration) to make storage permanent.',
    )
    return 'file:/tmp/aeroguard-family.db'
  }

  const candidates = [
    path.join(process.cwd(), 'db', 'custom.db'),
    path.join(process.cwd(), '.next', 'standalone', 'db', 'custom.db'),
    path.join(process.cwd(), '..', 'db', 'custom.db'),
    path.join(process.cwd(), '..', '..', 'db', 'custom.db'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return `file:${c}`
  }
  // nothing bundled — use the cwd copy and make sure its directory exists
  // (fresh clones ship an empty db/ — SQLite creates the file but never the dir)
  const dir = path.join(process.cwd(), 'db')
  try {
    mkdirSync(dir, { recursive: true })
  } catch { /* read-only fs — the serverless path above already handled it */ }
  return `file:${path.join(dir, 'custom.db')}`
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
  schemaReady: Promise<void> | undefined
  dbTarget: DbTarget | undefined
}

/** A remote libSQL/Turso endpoint (permanent storage) instead of a local file. */
function isRemoteLibsql(url: string): boolean {
  return /^libsql:/i.test(url) || /^https?:\/\//i.test(url)
}

export interface DbTarget {
  /** turso-remote = permanent hosted storage; file-ephemeral = data dies with the instance */
  kind: 'turso-remote' | 'file-ephemeral' | 'file-local'
  /** database host (Turso) — no token material, safe for /health */
  host?: string
  /** which env var supplied the URL */
  envSource: string
  /** set when the host looks like a per-deployment branch database (dpl-…) — data will NOT survive redeploys */
  warning?: string
}

/**
 * Picks the hosted-database candidate together with its auth token.
 *
 * Priority order (all remote-shaped only — file: URLs never win while any
 * remote exists):
 *   1. DATABASE_URL  — the OPERATOR's explicit override. This is what defeats
 *      the Vercel x Turso integration's per-deployment branch databases
 *      (hosts starting with "dpl-" are wiped with every deploy — the exact
 *      "all users vanish after a redeploy" bug). Point DATABASE_URL at the
 *      main database to make storage permanent.
 *   2. TURSO_DATABASE_URL — the integration-injected URL (convenient, but
 *      may be per-deployment when branching is enabled)
 *   3. LIBSQL_URL — legacy alias
 *
 * Tokens pair with their URL variable first, then fall back to whichever
 * token exists. An ?authToken=… query parameter on the URL is honoured too.
 */
export function remoteCandidate(env: NodeJS.ProcessEnv = process.env): { url: string; token?: string; source: string } | null {
  const urlVars: Array<[string | undefined, string | undefined, string]> = [
    [env.DATABASE_URL, env.DATABASE_AUTH_TOKEN, 'DATABASE_URL'],
    [env.TURSO_DATABASE_URL, env.TURSO_AUTH_TOKEN, 'TURSO_DATABASE_URL'],
    [env.LIBSQL_URL, env.LIBSQL_AUTH_TOKEN, 'LIBSQL_URL'],
  ]
  for (const [u, pairedToken, name] of urlVars) {
    const url = u?.trim()
    if (!url || !isRemoteLibsql(url)) continue
    let token = pairedToken?.trim() || authTokenCandidates(env)[0] || undefined
    let cleanUrl = url
    const q = url.indexOf('?')
    if (q !== -1) {
      cleanUrl = url.slice(0, q)
      if (!token) token = new URLSearchParams(url.slice(q + 1)).get('authToken') || undefined
    }
    return { url: cleanUrl, token, source: name }
  }
  return null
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
        ? 'per-deployment branch database — data will NOT survive redeploys. Fix: add DATABASE_URL + DATABASE_AUTH_TOKEN (pointing at your MAIN Turso database) in Vercel → Settings → Environment Variables, then redeploy. They win over the integration-injected TURSO_DATABASE_URL. Alternative: Vercel → Storage → Turso → point the Production environment at the main database.'
        : undefined
      globalForPrisma.dbTarget = { kind: 'turso-remote', host, envSource: remote.source, ...(warning ? { warning } : {}) }
    } else {
      globalForPrisma.dbTarget = {
        kind: IS_SERVERLESS ? 'file-ephemeral' : 'file-local',
        envSource: process.env.DATABASE_URL?.startsWith('file:') ? 'DATABASE_URL (file)' : 'auto-resolved',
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
          '       DATABASE_URL      = your MAIN Turso database URL   (libsql://… — from the Turso dashboard, NOT a dpl-* branch)\n' +
          '       DATABASE_AUTH_TOKEN = a token for that main database (turso db tokens create <db>)\n' +
          '     then redeploy. DATABASE_URL wins over the integration-injected TURSO_DATABASE_URL, so storage becomes permanent.\n' +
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
       "updatedAt" TEXT NOT NULL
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

/**
 * Creates every table the auth + family + saved-places features need and
 * upgrades older databases in place (idempotent, safe to run concurrently).
 *
 * Personal-data columns (name, conditions, outdoorHabits, email, place
 * labels) store AES-256-GCM ciphertext produced by src/lib/crypto.ts.
 */
export function ensureSchema(): Promise<void> {
  if (!globalForPrisma.schemaReady) {
    globalForPrisma.schemaReady = (async () => {
      // accounts — emailHash is the deterministic lookup key; emailEnc is the readable value
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "User" (
           "id"             TEXT     NOT NULL PRIMARY KEY,
           "emailHash"      TEXT     NOT NULL,
           "emailEnc"       TEXT     NOT NULL,
           "passwordHash"   TEXT     NOT NULL,
           "sessionVersion" INTEGER  NOT NULL DEFAULT 0,
           "createdAt"      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      )
      await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "User_emailHash_key" ON "User"("emailHash")`)
      // v4.6 — session revocation: accounts issued before this column existed default to version 0
      try {
        await db.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0`)
      } catch {
        /* column already exists — expected on upgraded databases */
      }

      // family members, owned by an account; legacy rows (userId='') belong to nobody
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "FamilyMember" (
           "id"            TEXT     NOT NULL PRIMARY KEY,
           "userId"        TEXT     NOT NULL DEFAULT '',
           "name"          TEXT     NOT NULL,
           "ageGroup"      TEXT     NOT NULL DEFAULT 'adult',
           "conditions"    TEXT     NOT NULL DEFAULT '',
           "outdoorHabits" TEXT     NOT NULL DEFAULT '',
           "outdoorHours"  INTEGER  NOT NULL DEFAULT 2,
           "locLabel"      TEXT,
           "locLat"        REAL,
           "locLon"        REAL,
           "createdAt"     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      )
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FamilyMember_userId_idx" ON "FamilyMember"("userId")`)

      // per-account saved places ("store their location in db too")
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "SavedLocation" (
           "id"        TEXT     NOT NULL PRIMARY KEY,
           "userId"    TEXT     NOT NULL,
           "label"     TEXT     NOT NULL,
           "lat"       REAL     NOT NULL,
           "lon"       REAL     NOT NULL,
           "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      )
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SavedLocation_userId_idx" ON "SavedLocation"("userId")`)

      // in-place upgrade for databases created before v2.3 (missing columns)
      for (const stmt of [
        `ALTER TABLE "FamilyMember" ADD COLUMN "userId" TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE "FamilyMember" ADD COLUMN "locLabel" TEXT`,
        `ALTER TABLE "FamilyMember" ADD COLUMN "locLat" REAL`,
        `ALTER TABLE "FamilyMember" ADD COLUMN "locLon" REAL`,
        `ALTER TABLE "FamilyMember" ADD COLUMN "alertThreshold" INTEGER`,
      ]) {
        try {
          await db.$executeRawUnsafe(stmt)
        } catch {
          /* column already exists — expected on upgraded databases */
        }
      }

      // v3.0 — backend-owned caches: the app serves users from THIS database
      // (never straight from the upstream APIs) so keys cannot be exhausted
      // by traffic and every refresh happens once, in the background.
      // NOTE: epoch columns are declared TEXT and store ISO timestamps.
      // libSQL/Turso reports numeric columns back as REAL through Hrana,
      // which breaks Prisma's integer/BigInt deserialisation on every read
      // (P2023 "number must be an integer"). ISO text sorts and compares
      // correctly and works identically on local SQLite.
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "DataCache" (
           "key"       TEXT     NOT NULL PRIMARY KEY,
           "payload"   TEXT     NOT NULL,
           "updatedAt" TEXT     NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "AiCache" (
           "key"       TEXT     NOT NULL PRIMARY KEY,
           "payload"   TEXT     NOT NULL,
           "updatedAt" TEXT     NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "Setting" (
           "key"   TEXT NOT NULL PRIMARY KEY,
           "value" TEXT NOT NULL
         )`,
      )

      // web-push subscriptions (one row per device; endpoint is the natural key)
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "PushSubscription" (
           "id"        TEXT     NOT NULL PRIMARY KEY,
           "userId"    TEXT     NOT NULL,
           "endpoint"  TEXT     NOT NULL,
           "p256dh"    TEXT     NOT NULL,
           "auth"      TEXT     NOT NULL,
           "createdAt" TEXT     NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint")`)
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PushSubscription_userId_idx" ON "PushSubscription"("userId")`)

      // one row per delivered member alert — the anti-spam ledger
      // kind: threshold | predictive | digest (which alert pipeline produced it)
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "AlertLog" (
           "id"        TEXT     NOT NULL PRIMARY KEY,
           "userId"    TEXT     NOT NULL,
           "memberId"  TEXT     NOT NULL,
           "aqi"       INTEGER  NOT NULL,
           "threshold" INTEGER  NOT NULL,
           "kind"      TEXT     NOT NULL DEFAULT 'threshold',
           "sentAt"    TEXT     NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AlertLog_member_idx" ON "AlertLog"("memberId", "sentAt")`)

      // v3.2 — alert delivery channels beyond the browser (browser-closed
      // fallback): Telegram bot chats (more channels may follow).
      // "target" stores AES-256-GCM ciphertext (chat id / phone number).
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "AlertChannel" (
           "id"        TEXT     NOT NULL PRIMARY KEY,
           "userId"    TEXT     NOT NULL,
           "kind"      TEXT     NOT NULL,
           "target"    TEXT     NOT NULL,
           "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      )
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AlertChannel_userId_idx" ON "AlertChannel"("userId")`)

      // v3.6 — Telegram bot chats: the queryable air assistant. One row per
      // chat; alert preferences are edited straight from the chat commands
      // AND mirrored from the web app (bidirectional sync).
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "TelegramChat" (
           "chatId"        TEXT     NOT NULL PRIMARY KEY,
           "username"      TEXT,
           "firstName"     TEXT,
           "alertsEnabled" INTEGER  NOT NULL DEFAULT 0,
           "threshold"     INTEGER  NOT NULL DEFAULT 200,
           "locLabel"      TEXT,
           "locLat"        REAL,
           "locLon"        REAL,
           "language"      TEXT     NOT NULL DEFAULT 'en',
           "createdAt"     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
           "updatedAt"     TEXT     NOT NULL,
           "lastSeenAt"    TEXT     NOT NULL
         )`,
      )

      // v3.7 — "Connect Telegram" deep-link flow: chats can be bound to an
      // AeroGuard account (alerts + preferences sync both ways).
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "TelegramLink" (
           "code"      TEXT     NOT NULL PRIMARY KEY,
           "userId"    TEXT     NOT NULL,
           "chatId"    TEXT,
           "createdAt" TEXT     NOT NULL,
           "expiresAt" TEXT     NOT NULL,
           "usedAt"    TEXT
         )`,
      )
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TelegramLink_userId_idx" ON "TelegramLink"("userId")`)

      // upgrade: AlertLog rows created before v3.2 have no "kind" column
      try {
        await db.$executeRawUnsafe(`ALTER TABLE "AlertLog" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'threshold'`)
      } catch {
        /* column already exists — expected on upgraded databases */
      }

      // upgrade: TelegramChat rows created before v3.7 have no account link
      try {
        await db.$executeRawUnsafe(`ALTER TABLE "TelegramChat" ADD COLUMN "userId" TEXT`)
      } catch {
        /* column already exists — expected on upgraded databases */
      }
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TelegramChat_userId_idx" ON "TelegramChat"("userId")`)

      // upgrade: databases created before v3.3 hold these tables with
      // INTEGER/BIGINT-declared epoch columns — on libSQL/Turso the Hrana
      // transport surfaces such columns as REAL floats and every Prisma read
      // or upsert fails with P2023 ("number must be an integer"). All four
      // are pure caches / ledgers — dropping and recreating loses nothing
      // that matters.
      for (const table of ['DataCache', 'AiCache', 'PushSubscription', 'AlertLog']) {
        const meta = (await db.$queryRawUnsafe<Array<{ sql?: string }>>(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${table}'`,
        )) as Array<{ sql?: string }>
        const ddl = meta[0]?.sql ?? ''
        if (/"\s*(updatedAt|createdAt|sentAt)"\s+(INTEGER|BIGINT|REAL|FLOAT)/i.test(ddl)) {
          await db.$executeRawUnsafe(`DROP TABLE "${table}"`)
          await db.$executeRawUnsafe(
            table === 'DataCache'
              ? `CREATE TABLE "DataCache" ("key" TEXT NOT NULL PRIMARY KEY, "payload" TEXT NOT NULL, "updatedAt" TEXT NOT NULL)`
              : table === 'AiCache'
                ? `CREATE TABLE "AiCache" ("key" TEXT NOT NULL PRIMARY KEY, "payload" TEXT NOT NULL, "updatedAt" TEXT NOT NULL)`
                : table === 'PushSubscription'
                  ? `CREATE TABLE "PushSubscription" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "endpoint" TEXT NOT NULL, "p256dh" TEXT NOT NULL, "auth" TEXT NOT NULL, "createdAt" TEXT NOT NULL)`
                  : `CREATE TABLE "AlertLog" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "memberId" TEXT NOT NULL, "aqi" INTEGER NOT NULL, "threshold" INTEGER NOT NULL, "kind" TEXT NOT NULL DEFAULT 'threshold', "sentAt" TEXT NOT NULL)`,
          )
        }
      }
      await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint")`)
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PushSubscription_userId_idx" ON "PushSubscription"("userId")`)
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AlertLog_member_idx" ON "AlertLog"("memberId", "sentAt")`)

      // privacy: rows created before the auth system have no owner and can
      // never be displayed again — remove them instead of leaving plaintext
      // family data lying around in the database file
      await db.$executeRawUnsafe(`DELETE FROM "FamilyMember" WHERE "userId" = ''`)
    })()
      .then(() => undefined)
      .catch((e) => {
        globalForPrisma.schemaReady = undefined
        throw e
      })
  }
  return globalForPrisma.schemaReady
}

/** Back-compat alias used by the family routes. */
export const ensureFamilySchema = ensureSchema
