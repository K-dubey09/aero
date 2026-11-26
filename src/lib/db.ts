import path from 'path'
import { existsSync, mkdirSync } from 'fs'
import { PrismaClient } from '@prisma/client'

/**
 * Resolves the SQLite location without requiring a correct .env file:
 * - honours DATABASE_URL when set AND its directory actually exists (guards
 *   against broken inherited environments pointing at missing paths — in that
 *   case it warns and auto-resolves instead of crashing every request)
 * - serverless platforms (Vercel / Netlify / Lambda): only /tmp is writable
 *   and the repo's db/custom.db is not bundled into the lambda, so point the
 *   client at a writable temp file instead. Data lives for the warm instance
 *   (see ensureSchema) — set a hosted DATABASE_URL for permanence.
 * - otherwise locates the bundled db file across every plausible base
 *   directory, because the cwd differs between `next dev`, `next start`, the
 *   standalone server and its worker processes.
 */
const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

function resolveDatabaseUrl(): string {
  const explicit = process.env.DATABASE_URL
  if (explicit) {
    if (!explicit.startsWith('file:')) return explicit // postgres/mysql/etc. pass through
    const filePath = explicit.slice(5)
    if (existsSync(path.dirname(filePath))) return explicit
    console.warn(
      `[db] DATABASE_URL points into a missing directory ("${explicit}") — ` +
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

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    datasourceUrl: resolveDatabaseUrl(),
  })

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
      // NOTE: epoch-millis columns are declared BIGINT (not INTEGER) — Prisma
      // deserialises columns declared as INTEGER into 32-bit ints, which
      // overflows on real timestamps.
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "DataCache" (
           "key"       TEXT     NOT NULL PRIMARY KEY,
           "payload"   TEXT     NOT NULL,
           "updatedAt" BIGINT   NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "AiCache" (
           "key"       TEXT     NOT NULL PRIMARY KEY,
           "payload"   TEXT     NOT NULL,
           "updatedAt" BIGINT   NOT NULL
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
           "createdAt" BIGINT   NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint")`)
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PushSubscription_userId_idx" ON "PushSubscription"("userId")`)

      // one row per delivered member alert — the 6-hour anti-spam ledger
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "AlertLog" (
           "id"        TEXT     NOT NULL PRIMARY KEY,
           "userId"    TEXT     NOT NULL,
           "memberId"  TEXT     NOT NULL,
           "aqi"       INTEGER  NOT NULL,
           "threshold" INTEGER  NOT NULL,
           "sentAt"    BIGINT   NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AlertLog_member_idx" ON "AlertLog"("memberId", "sentAt")`)

      // upgrade: databases created before v3.0.1 hold these tables with
      // INTEGER-declared epoch columns (overflow on read). All four are pure
      // caches / ledgers — dropping and recreating loses nothing that matters.
      for (const table of ['DataCache', 'AiCache', 'PushSubscription', 'AlertLog']) {
        const meta = (await db.$queryRawUnsafe<Array<{ sql?: string }>>(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${table}'`,
        )) as Array<{ sql?: string }>
        const ddl = meta[0]?.sql ?? ''
        if (/\"\s*(updatedAt|createdAt|sentAt)\"\s+INTEGER/i.test(ddl)) {
          await db.$executeRawUnsafe(`DROP TABLE "${table}"`)
          await db.$executeRawUnsafe(
            table === 'DataCache'
              ? `CREATE TABLE "DataCache" ("key" TEXT NOT NULL PRIMARY KEY, "payload" TEXT NOT NULL, "updatedAt" BIGINT NOT NULL)`
              : table === 'AiCache'
                ? `CREATE TABLE "AiCache" ("key" TEXT NOT NULL PRIMARY KEY, "payload" TEXT NOT NULL, "updatedAt" BIGINT NOT NULL)`
                : table === 'PushSubscription'
                  ? `CREATE TABLE "PushSubscription" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "endpoint" TEXT NOT NULL, "p256dh" TEXT NOT NULL, "auth" TEXT NOT NULL, "createdAt" BIGINT NOT NULL)`
                  : `CREATE TABLE "AlertLog" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "memberId" TEXT NOT NULL, "aqi" INTEGER NOT NULL, "threshold" INTEGER NOT NULL, "sentAt" BIGINT NOT NULL)`,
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
