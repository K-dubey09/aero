/**
 * Auth glue for route handlers.
 *
 * Sessions are stateless HMAC cookies, but REVOCATION is enforced against the
 * database: every token carries the account's sessionVersion at issue time,
 * and getSessionUser() refuses tokens whose version no longer matches the
 * account. Bumping sessionVersion (password change, compromise response)
 * invalidates every previously issued token for that account immediately.
 * If the database is briefly unavailable, the signature still stands (the
 * cookie itself remains cryptographically valid) — personalization degrades
 * anyway, and revocation is enforced again the moment the DB is back.
 */
import { NextRequest, NextResponse } from 'next/server'
import { signSession, verifySession, ensureProductionSecret } from './crypto'
import { db } from './db'

export const SESSION_COOKIE = 'aeroguard_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

interface AuthedSession { uid: string; sessionVersion: number }

export async function getSessionUser(req: NextRequest): Promise<AuthedSession | null> {
  ensureProductionSecret() // P0: production without a secret refuses every session
  const token = req.cookies.get(SESSION_COOKIE)?.value
  const payload = verifySession(token)
  if (!payload) return null
  try {
    const user = await db.user.findUnique({
      where: { id: payload.uid },
      select: { sessionVersion: true },
    })
    if (!user) return null // account deleted since the cookie was issued
    if ((payload.sv ?? 0) !== user.sessionVersion) return null // revoked (password changed / rotated)
    return { uid: payload.uid, sessionVersion: user.sessionVersion }
  } catch {
    // DB outage: keep the cryptographically valid cookie working — the same
    // stance as before; revocation resumes as soon as the DB answers.
    return { uid: payload.uid, sessionVersion: payload.sv ?? 0 }
  }
}

/** Sign with the account's CURRENT sessionVersion so existing tokens die on bump. */
export function setSessionCookie(res: NextResponse, uid: string, sessionVersion = 0): NextResponse {
  res.cookies.set(SESSION_COOKIE, signSession(uid, SESSION_TTL_MS, sessionVersion), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
  return res
}

export function clearSessionCookie(res: NextResponse): NextResponse {
  res.cookies.set(SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  })
  return res
}

// ---------------------------------------------------------------- brute-force limiter (kept for unit tests + as the local tier)

const ATTEMPTS = new Map<string, number[]>()
const WINDOW_MS = 5 * 60 * 1000
const MAX_ATTEMPTS = 8

/**
 * In-memory sliding-window limiter keyed by ip+email. The ROUTES use the
 * shared rateLimitGlobal() (memory + Upstash + Turso tiers) — this local
 * helper remains exported for unit tests and as a same-instance short
 * circuit when the shared tiers are unavailable.
 */
export function allowLoginAttempt(key: string): boolean {
  const now = Date.now()
  const list = (ATTEMPTS.get(key) ?? []).filter((t) => now - t < WINDOW_MS)
  if (list.length >= MAX_ATTEMPTS) {
    ATTEMPTS.set(key, list)
    return false
  }
  list.push(now)
  ATTEMPTS.set(key, list)
  if (ATTEMPTS.size > 5000) {
    // crude memory guard for long-lived processes
    for (const [k, v] of ATTEMPTS) {
      if (v.every((t) => now - t >= WINDOW_MS)) ATTEMPTS.delete(k)
    }
  }
  return true
}
