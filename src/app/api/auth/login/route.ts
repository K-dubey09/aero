import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { setSessionCookie } from '@/lib/auth'
import { AUTH_LIMITS, rateLimitGlobal, subjectKey } from '@/lib/rate-limit'
import { decryptField, lookupHash, verifyPassword , ensureProductionSecret } from '@/lib/crypto'

export const dynamic = 'force-dynamic'

/**
 * POST /api/auth/login — verify { email, password } and issue the session
 * cookie. Brute-force limited through the SHARED tiers (per-instance memory
 * + deployment-wide Turso window + optional Upstash), so a burst cannot hop
 * between serverless instances. Verification is constant-time and computed
 * with ASYNC scrypt (never blocks the event loop).
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { email?: string; password?: string } | null
  const email = (body?.email ?? '').trim().toLowerCase()
  const password = body?.password ?? ''

  ensureProductionSecret() // P0: refuse to touch credentials without a real secret
  const gate = await rateLimitGlobal(subjectKey(req, null, 'auth:login'), AUTH_LIMITS.login)
  if (!gate.ok) {
    return NextResponse.json(
      { error: 'Too many attempts — wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(gate.retryAfterSec) } },
    )
  }

  try {
    await ensureSchema()
    const user = await db.user.findUnique({ where: { emailHash: lookupHash(email) } })
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return NextResponse.json({ error: 'Wrong email or password.' }, { status: 401 })
    }
    return setSessionCookie(
      NextResponse.json({ user: { id: user.id, email: decryptField(user.emailEnc) || email } }),
      user.id,
      user.sessionVersion,
    )
  } catch (e) {
    console.error('[auth/login]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Sign-in is unavailable right now — please retry.' }, { status: 500 })
  }
}
