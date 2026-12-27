/**
 * @module db/resolve
 * Resolves the database location without requiring a correct .env file:
 * - a HOSTED database always wins: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are
 *   the ONLY database credentials — the canonical names (v4.10; the old
 *   DATABASE_URL / DATABASE_AUTH_TOKEN / LIBSQL_* aliases were removed so a
 *   deployment can never resolve the wrong pair). A file:-style URL is IGNORED
 *   whenever a remote URL exists (a stray local path must never silently
 *   downgrade storage to something ephemeral — that was the "all users vanish
 *   after every deploy" bug).
 * - serverless platforms (Vercel / Netlify / Lambda): only /tmp is writable
 *   and the repo's db/custom.db is not bundled into the lambda, so without a
 *   hosted database the client falls back to a writable temp file (data lives
 *   only for the warm instance) — loudly logged and reported by /health as
 *   kind "file-ephemeral" so the situation is never silent.
 * - otherwise locates the bundled db file across every plausible base
 *   directory, because the cwd differs between `next dev`, `next start`, the
 *   standalone server and its worker processes.
 *
 * Pure env/fs resolution — no Prisma client is created here. dbTargetInfo()
 * exposes the resolved target for /health (kind + host + which env var won).
 */

import path from 'path'
import { existsSync, mkdirSync } from 'fs'

/**
 * The accepted spellings of the database URL, in RESOLUTION priority order:
 * the winning remote URL first (TURSO_DATABASE_URL — the only credential
 * pair since v4.10), then any file: candidates (local dev points
 * TURSO_DATABASE_URL at "file:../db/custom.db"). A file:-style URL must
 * never silently downgrade a deployment with a working hosted database to
 * an ephemeral local file (the "all users vanish after a deploy" class of
 * bug).
 */
export function databaseUrlCandidates(): string[] {
  const remote = remoteCandidate()?.url
  const files = [process.env.TURSO_DATABASE_URL].filter(
    (u): u is string => Boolean(u && u.trim() && u.startsWith('file:')),
  )
  return [...(remote ? [remote] : []), ...files]
}

/** The auth token that unlocks a hosted libSQL/Turso database. */
function authTokenCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.TURSO_AUTH_TOKEN].filter((t): t is string => Boolean(t && t.trim()))
}

export const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

export function resolveDatabaseUrl(): string {
  // 1. a hosted database ALWAYS wins — TURSO_DATABASE_URL is the only remote
  //    candidate (v4.10 canonical pair). A file:-style URL is only considered
  //    when no remote URL exists at all.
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
    // turbopackIgnore: these candidates probe several likely db homes at
    // runtime; without it Turbopack traces the whole project into the server
    // bundle. standalone-postbuild.mjs copies db/ explicitly, so tracing is
    // unnecessary here.
    if (existsSync(/*turbopackIgnore: true*/ c)) return `file:${c}`
  }
  // nothing bundled — use the cwd copy and make sure its directory exists
  // (fresh clones ship an empty db/ — SQLite creates the file but never the dir)
  const dir = path.join(process.cwd(), 'db')
  try {
    mkdirSync(dir, { recursive: true })
  } catch { /* read-only fs — the serverless path above already handled it */ }
  return `file:${path.join(dir, 'custom.db')}`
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
 * TURSO_DATABASE_URL + TURSO_AUTH_TOKEN are the ONLY credential pair since
 * v4.10 (the Vercel x Turso integration injects exactly these names; the
 * legacy DATABASE_URL / DATABASE_AUTH_TOKEN / LIBSQL_* aliases were retired
 * so a deployment can never resolve a stale or mismatched pair — the cause
 * of the historical "users vanish after a redeploy" incident class).
 *
 * An ?authToken=… query parameter on the URL is honoured too.
 */
export function remoteCandidate(env: NodeJS.ProcessEnv = process.env): { url: string; token?: string; source: string } | null {
  const urlVars: Array<[string | undefined, string | undefined, string]> = [
    [env.TURSO_DATABASE_URL, env.TURSO_AUTH_TOKEN, 'TURSO_DATABASE_URL'],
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
