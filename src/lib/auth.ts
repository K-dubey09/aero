/**
 * Auth glue for route handlers: session cookie reading/writing and a small
 * in-memory brute-force limiter for the login endpoint.
 */
import { NextRequest, NextResponse } from 'next/server'
import { signSession, verifySession } from './crypto'

export const SESSION_COOKIE = 'aeroguard_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

export function getSessionUser(req: NextRequest): { uid: string } | null {
  const token = req.cookies.get(SESSION_COOKIE)?.value
  const payload = verifySession(token)
  return payload ? { uid: payload.uid } : null
}

export function setSessionCookie(res: NextResponse, uid: string): NextResponse {
  res.cookies.set(SESSION_COOKIE, signSession(uid, SESSION_TTL_MS), {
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

// ---------------------------------------------------------------- login rate limiting

const ATTEMPTS = new Map<string, number[]>()
const WINDOW_MS = 5 * 60 * 1000
const MAX_ATTEMPTS = 8

/** Sliding-window limiter keyed by ip+email. Returns true when the attempt is allowed. */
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
