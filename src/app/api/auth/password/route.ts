import { NextRequest, NextResponse } from 'next/server'
import { clearSessionCookie, getSessionUser, setSessionCookie } from '@/lib/auth'
import { db, ensureSchema } from '@/lib/db'
import { AUTH_LIMITS, rateLimitGlobal, subjectKey } from '@/lib/rate-limit'
import { hashPassword, verifyPassword , ensureProductionSecret } from '@/lib/crypto'

export const dynamic = 'force-dynamic'

/**
 * POST /api/auth/password — change the account password { currentPassword,
 * newPassword }. Requires the CURRENT password, bumps the account's
 * sessionVersion so every previously issued session token is invalidated
 * immediately (a stolen cookie dies here even if it was copied), then
 * issues a fresh cookie signed with the new version.
 */
export async function POST(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in first.', code: 'auth_required' }, { status: 401 })
  }

  ensureProductionSecret() // P0: refuse credential changes without a real secret
  const gate = await rateLimitGlobal(subjectKey(req, session.uid, 'auth:password'), AUTH_LIMITS.password)
  if (!gate.ok) {
    return NextResponse.json(
      { error: 'Too many attempts — wait a few minutes.' },
      { status: 429, headers: { 'Retry-After': String(gate.retryAfterSec) } },
    )
  }

  const body = (await req.json().catch(() => null)) as { currentPassword?: string; newPassword?: string } | null
  const current = body?.currentPassword ?? ''
  const next = body?.newPassword ?? ''
  if (next.length < 8 || next.length > 128) {
    return NextResponse.json({ error: 'New password must be at least 8 characters.' }, { status: 400 })
  }

  try {
    await ensureSchema()
    const user = await db.user.findUnique({ where: { id: session.uid } })
    if (!user || !(await verifyPassword(current, user.passwordHash))) {
      return NextResponse.json({ error: 'Current password is incorrect.' }, { status: 403 })
    }
    const newVersion = user.sessionVersion + 1
    await db.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(next), sessionVersion: newVersion },
    })
    // every older token is now invalid (sv mismatch) — hand out the new one
    return setSessionCookie(NextResponse.json({ ok: true }), user.id, newVersion)
  } catch (e) {
    console.error('[auth/password]', e instanceof Error ? e.message : e)
    return clearSessionCookie(
      NextResponse.json({ error: 'Could not change the password right now — please retry.' }, { status: 500 }),
    )
  }
}
