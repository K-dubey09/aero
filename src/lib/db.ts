import path from 'path'
import { existsSync, mkdirSync } from 'fs'
import { PrismaClient } from '@prisma/client'
import { PrismaLibSQL } from '@prisma/adapter-libsql'

/**
 * Resolves the database location without requiring a correct .env file:
 * - honours DATABASE_URL when set AND its directory actually exists (guards
 *   against broken inherited environments pointing at missing paths — in that
 *   case it warns and auto-resolves instead of crashing every request)
 * - falls back to the Vercel x Turso integration variable names
 *   (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN) and the older libSQL ones
 *   (LIBSQL_URL / LIBSQL_AUTH_TOKEN) — the app picks a hosted database up
 *   with ZERO configuration the moment the integration is connected
 * - serverless platforms (Vercel / Netlify / Lambda): only /tmp is writable
 *   and the repo's db/custom.db is not bundled into the lambda, so point the
 *   client at a writable temp file instead. Data lives for the warm instance
 *   (see ensureSchema) — set a hosted database URL for permanence.
 * - otherwise locates the bundled db file across every plausible base
 *   directory, because the cwd differs between `next dev`, `next start`, the
 *   standalone server and its worker processes.
 */

/**
 * Every accepted spelling of the database URL, in priority order.
 * DATABASE_URL is the classic Prisma name; TURSO_* / LIBSQL_* are what the
 * hosting integrations inject automatically.
 */
export function databaseUrlCandidates(): string[] {
  return [
    process.env.DATABASE_URL,
    process.env.TURSO_DATABASE_URL,
    process.env.LIBSQL_URL,
  ].filter((u): u is string => Boolean(u && u.trim()))
}

/** Same for the auth token that unlocks a hosted libSQL/Turso database. */
function authTokenCandidates(): string[] {
  return [
    process.env.DATABASE_AUTH_TOKEN,
    process.env.TURSO_AUTH_TOKEN,
    process.env.LIBSQL_AUTH_TOKEN,
  ].filter((t): t is string => Boolean(t && t.trim()))
}

const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

function resolveDatabaseUrl(): string {
  const explicit = databaseUrlCandidates()[0]
  if (explicit) {
    if (!explicit.startsWith('file:')) return explicit // libsql:/postgres/mysql/etc. pass through
    const filePath = explicit.slice(5)
    if (existsSync(path.dirname(filePath))) return explicit
    console.warn(
      `[db] database URL points into a missing directory ("${explicit}") — ` +
      'ignoring it and auto-resolving the SQLite location instead.',
    )
  }

  if (IS_SERVERLESS) return 'file:/tmp/aeroguard-family.db'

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
}

/** A remote libSQL/Turso endpoint (permanent storage) instead of a local file. */
function isRemoteLibsql(url: string): boolean {
  return /^libsql:/i.test(url) || /^https?:\/\//i.test(url)
}

function createPrismaClient(): PrismaClient {
  const url = resolveDatabaseUrl()
  if (isRemoteLibsql(url)) {
    // Hosted Turso (libSQL) — family data and the backend caches survive
    // cold starts, new instances and redeploys. The auth token may arrive
    // as DATABASE_AUTH_TOKEN, as the Turso integration's TURSO_AUTH_TOKEN,
    // the legacy LIBSQL_AUTH_TOKEN, or appended to the URL (?authToken=…).
    let authToken = authTokenCandidates()[0] || undefined
    let cleanUrl = url
    const q = url.indexOf('?')
    if (q !== -1) {
      cleanUrl = url.slice(0, q)
      if (!authToken) {
        authToken = new URLSearchParams(url.slice(q + 1)).get('authToken') || undefined
      }
    }
    return new PrismaClient({ adapter: new PrismaLibSQL({ url: cleanUrl, authToken }) })
  }
  return new PrismaClient({ datasourceUrl: url })
}

export const db = globalForPrisma.prisma ?? createPrismaClient()

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db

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
           "id"           TEXT     NOT NULL PRIMARY KEY,
           "emailHash"    TEXT     NOT NULL,
           "emailEnc"     TEXT     NOT NULL,
           "passwordHash" TEXT     NOT NULL,
           "createdAt"    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      )
      await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "User_emailHash_key" ON "User"("emailHash")`)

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
        if (/\"\s*(updatedAt|createdAt|sentAt)\"\s+(INTEGER|BIGINT|REAL|FLOAT)/i.test(ddl)) {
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
