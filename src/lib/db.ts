import path from 'path'
import { PrismaClient } from '@prisma/client'

/**
 * Resolves the SQLite location without requiring a .env file:
 * - honours DATABASE_URL when set (use an absolute `file:` path in production
 *   containers for clarity)
 * - serverless platforms (Vercel / Netlify / Lambda): only /tmp is writable
 *   and the repo's db/custom.db is not bundled into the lambda, so point the
 *   client at a writable temp file instead. Data lives for the warm instance
 *   (see ensureFamilySchema below) — use a hosted Postgres/Turso DATABASE_URL
 *   for permanent persistence.
 * - otherwise falls back to <current working directory>/db/custom.db, which is
 *   correct for dev (project root), `next start`, and the standalone build
 *   (the db/ folder is copied next to server.js).
 */
const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  if (IS_SERVERLESS) return 'file:/tmp/aeroguard-family.db'
  return `file:${path.join(process.cwd(), 'db', 'custom.db')}`
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
  familySchemaReady: Promise<void> | undefined
}

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    datasourceUrl: resolveDatabaseUrl(),
  })

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db

/**
 * Creates the FamilyMember table when it does not exist yet (serverless temp
 * databases start empty). Runs at most once per process; on failure the
 * promise is cleared so the next request retries.
 */
export function ensureFamilySchema(): Promise<void> {
  if (!globalForPrisma.familySchemaReady) {
    globalForPrisma.familySchemaReady = db
      .$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "FamilyMember" (
           "id"            TEXT     NOT NULL PRIMARY KEY,
           "name"          TEXT     NOT NULL,
           "ageGroup"      TEXT     NOT NULL DEFAULT 'adult',
           "conditions"    TEXT     NOT NULL DEFAULT '',
           "outdoorHabits" TEXT     NOT NULL DEFAULT '',
           "outdoorHours"  INTEGER  NOT NULL DEFAULT 2,
           "createdAt"     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      )
      .then(() => undefined)
      .catch((e) => {
        globalForPrisma.familySchemaReady = undefined
        throw e
      })
  }
  return globalForPrisma.familySchemaReady
}
