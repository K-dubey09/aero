import { NextRequest, NextResponse } from 'next/server'
import { getSessionUser } from '@/lib/auth'
import { db, ensureSchema } from '@/lib/db'
import { decryptField } from '@/lib/crypto'

export const dynamic = 'force-dynamic'

/** GET /api/auth/me — the current session user (or null). 200 in both cases. */
export async function GET(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) return NextResponse.json({ user: null })
  try {
    await ensureSchema()
    const user = await db.user.findUnique({ where: { id: session.uid }, select: { emailEnc: true } })
    if (!user) return NextResponse.json({ user: null }) // account deleted since cookie was issued
    return NextResponse.json({ user: { id: session.uid, email: decryptField(user.emailEnc) } })
  } catch {
    // DB unavailable (e.g. cold serverless instance) — keep the cookie valid anyway
    return NextResponse.json({ user: { id: session.uid, email: '' } })
  }
}
