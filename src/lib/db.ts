import path from 'path'
import { PrismaClient } from '@prisma/client'

/**
 * Resolves the SQLite location without requiring a .env file:
 * - honours DATABASE_URL when set (use an absolute `file:` path in production
 *   containers for clarity)
 * - otherwise falls back to <current working directory>/db/custom.db, which is
 *   correct for dev (project root), `next start`, and the standalone build
 *   (the db/ folder is copied next to server.js).
 */
function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  return `file:${path.join(process.cwd(), 'db', 'custom.db')}`
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    datasourceUrl: resolveDatabaseUrl(),
  })

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db
