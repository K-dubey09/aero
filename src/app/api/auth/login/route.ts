import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { allowLoginAttempt, setSessionCookie } from '@/lib/auth'
import { decryptField, lookupHash, verifyPassword } from '@/lib/crypto'

export const dynamic = 'force-dynamic'

/**
 * POST /api/auth/login — verify { email, password } and issue the session
 * cookie. Brute-force limited per IP+email; verification is constant-time.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { email?: string; password?: string } | null
  const email = (body?.email ?? '').trim().toLowerCase()
  const password = body?.password ?? ''

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local'
  const key = `login:${ip}:${lookupHash(email)}`
  if (!allowLoginAttempt(key)) {
    return NextResponse.json({ error: 'Too many attempts — wait a few minutes and try again.' }, { status: 429 })
  }

  try {
    await ensureSchema()
    const user = await db.user.findUnique({ where: { emailHash: lookupHash(email) } })
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return NextResponse.json({ error: 'Wrong email or password.' }, { status: 401 })
    }
    return setSessionCookie(
      NextResponse.json({ user: { id: user.id, email: decryptField(user.emailEnc) || email } }),
      user.id,
    )
  } catch (e) {
    console.error('[auth/login]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Sign-in is unavailable right now — please retry.' }, { status: 500 })
  }
}
