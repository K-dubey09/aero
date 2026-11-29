import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { getSessionUser } from '@/lib/auth'
import { decryptField, encryptField } from '@/lib/crypto'

export const dynamic = 'force-dynamic'

const MAX_PLACES = 12

/**
 * GET /api/locations — the signed-in user's saved places (labels decrypted).
 * 401 { code: 'auth_required' } when not signed in.
 */
export async function GET(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in to keep your saved places.', code: 'auth_required' }, { status: 401 })
  }
  try {
    await ensureSchema()
    const rows = await db.savedLocation.findMany({
      where: { userId: session.uid },
      orderBy: { createdAt: 'desc' },
      take: MAX_PLACES,
    })
    return NextResponse.json({
      places: rows.map((r) => ({ id: r.id, label: decryptField(r.label) || 'Saved place', lat: r.lat, lon: r.lon })),
    })
  } catch (e) {
    // DB outage ≠ "no saved places": answer 503 so the UI can distinguish
    console.error('[locations/GET]', e instanceof Error ? e.message : e)
    return NextResponse.json(
      { error: 'Saved places are unavailable right now — the database did not answer.', code: 'db_unavailable' },
      { status: 503 },
    )
  }
}

/**
 * POST /api/locations { label, lat, lon } — persist a place for the signed-in
 * user only (deduped on rounded coordinates, capped to the newest 12).
 */
export async function POST(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in to save places.', code: 'auth_required' }, { status: 401 })
  }
  const body = (await req.json().catch(() => null)) as { label?: string; lat?: number; lon?: number } | null
  const lat = Number(body?.lat)
  const lon = Number(body?.lon)
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return NextResponse.json({ error: 'Invalid coordinates.' }, { status: 400 })
  }
  const label = (body?.label ?? '').trim().slice(0, 80) || 'Saved place'

  try {
    await ensureSchema()
    const latR = Math.round(lat * 10000) / 10000
    const lonR = Math.round(lon * 10000) / 10000
    const existing = await db.savedLocation.findFirst({ where: { userId: session.uid, lat: latR, lon: lonR } })
    if (existing) return NextResponse.json({ place: { id: existing.id, label: decryptField(existing.label), lat: existing.lat, lon: existing.lon }, deduped: true })

    // ATOMIC cap: count → evict-oldest → create run inside ONE transaction,
    // so two concurrent saves at the limit can never overshoot it (audit P2)
    const place = await db.$transaction(async (tx) => {
      const count = await tx.savedLocation.count({ where: { userId: session.uid } })
      if (count >= MAX_PLACES) {
        const oldest = await tx.savedLocation.findFirstOrThrow({
          where: { userId: session.uid },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        })
        await tx.savedLocation.delete({ where: { id: oldest.id } })
      }
      return tx.savedLocation.create({
        data: { userId: session.uid, label: encryptField(label), lat: latR, lon: lonR },
      })
    })
    return NextResponse.json({ place: { id: place.id, label, lat: place.lat, lon: place.lon } }, { status: 201 })
  } catch (e) {
    console.error('[locations/POST]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Could not save the place right now.' }, { status: 500 })
  }
}

/** DELETE /api/locations?id=… — remove the signed-in user's own place. */
export async function DELETE(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in first.', code: 'auth_required' }, { status: 401 })
  }
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 })
  try {
    await ensureSchema()
    // ownership check: deleteMany scoped by userId — another user's id does nothing
    const res = await db.savedLocation.deleteMany({ where: { id, userId: session.uid } })
    return NextResponse.json({ ok: res.count > 0 })
  } catch (e) {
    console.error('[locations/DELETE]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Could not remove the place right now.' }, { status: 500 })
  }
}
