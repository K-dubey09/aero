/**
 * Prisma client + schema bootstrap for AeroGuard — public facade.
 *
 * Storage resolution (see db/resolve): a hosted Turso/libSQL database always
 * wins over file: URLs (a stray local path must never silently downgrade
 * storage — the "all users vanish after every deploy" bug); on serverless
 * without a hosted database the client falls back to an ephemeral /tmp file,
 * loudly logged and reported by /health as kind "file-ephemeral"; otherwise
 * the bundled db/custom.db is located across every plausible base directory.
 *
 * This file is the PUBLIC FACADE: implementation lives in src/lib/db/*
 * (resolve — pure env/fs URL resolution; client — the Prisma singleton, the
 * shared rate-limit window store and dbTargetInfo; schema — idempotent
 * CREATE TABLE / in-place upgrades). Re-exports only, so every existing
 * import — app code and tests — keeps working unchanged. Key inputs: env
 * (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN), the resolved database. Key outputs:
 * the shared `db` PrismaClient, ensureSchema() (cached, failure-retryable),
 * the /health DbTarget view. Failure modes: a missing/misconfigured database
 * degrades loudly (warnings, ephemeral-kind reporting) instead of crashing;
 * ensureSchema resets its cached promise on failure so the next caller
 * retries.
 */

export {
  databaseUrlCandidates,
  remoteCandidate,
} from './db/resolve'
export type { DbTarget } from './db/resolve'

export { db, dbTargetInfo } from './db/client'
export { ensureSchema } from './db/schema'
export { ensureSchema as ensureFamilySchema } from './db/schema'
