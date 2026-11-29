import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { setSessionCookie } from '@/lib/auth'
import { AUTH_LIMITS, rateLimitGlobal, subjectKey } from '@/lib/rate-limit'
import { encryptField, hashPassword, lookupHash , ensureProductionSecret } from '@/lib/crypto'

export const dynamic = 'force-dynamic'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/**
 * POST /api/auth/register — create an account { email, password }.
 * The email is stored encrypted (emailEnc) plus a deterministic HMAC
 * (emailHash) used for login lookup; the password is scrypt-hashed
 * asynchronously (never blocks the event loop). Rate limited through the
 * SHARED tiers so instance-hopping registration bursts are impossible.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { email?: string; password?: string } | null
  const email = (body?.email ?? '').trim().toLowerCase()
  const password = body?.password ?? ''

  if (!EMAIL_RE.test(email) || email.length > 120) {
    return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 })
  }
  if (password.length < 8 || password.length > 128) {
    return NextResponse.json({ error: 'Password must be at least 8 characters.' }, { status: 400 })
  }

  ensureProductionSecret() // P0: refuse to create accounts without a real secret
  const gate = await rateLimitGlobal(subjectKey(req, null, 'auth:register'), AUTH_LIMITS.register)
  if (!gate.ok) {
    return NextResponse.json(
      { error: 'Too many attempts — wait a few minutes.' },
      { status: 429, headers: { 'Retry-After': String(gate.retryAfterSec) } },
    )
  }

  try {
    await ensureSchema()
    const emailHash = lookupHash(email)
    const existing = await db.user.findUnique({ where: { emailHash }, select: { id: true } })
    if (existing) {
      return NextResponse.json({ error: 'This email already has an account — please sign in.' }, { status: 409 })
    }
    const user = await db.user.create({
      data: {
        emailHash,
        emailEnc: encryptField(email),
        passwordHash: await hashPassword(password),
        sessionVersion: 0,
      },
      select: { id: true },
    })
    return setSessionCookie(NextResponse.json({ user: { id: user.id, email } }, { status: 201 }), user.id, 0)
  } catch (e) {
    console.error('[auth/register]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Could not create the account right now — please retry.' }, { status: 500 })
  }
}
