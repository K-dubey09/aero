import { NextResponse } from 'next/server'
import { clearSessionCookie } from '@/lib/auth'

export const dynamic = 'force-dynamic'

/** POST /api/auth/logout — drop the session cookie. */
export async function POST() {
  return clearSessionCookie(NextResponse.json({ ok: true }))
}
