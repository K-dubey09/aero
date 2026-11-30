import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { getSessionUser } from '@/lib/auth'
import { decryptField, encryptField } from '@/lib/crypto'
import { invalidateUserCache, readUserCache, writeUserCache } from '@/lib/user-cache'
import type { SavedLocation } from '@prisma/client'

export const dynamic = 'force-dynamic'

const MAX_PLACES = 12

/**
 * Saved places — PRIVATE PER ACCOUNT, under the v4.9 user-cache contract
 * (src/lib/user-cache.ts): the DATABASE is the source of truth, rows change
 * only through these user-driven mutations, reads are served through the
 * shared Redis tier (24 h retention, ciphertext rows only — labels are
 * decrypted here per request), `GET ?refresh=hard` bypasses the cache copy
 * and re-reads the database, and every successful mutation writes the fresh
 * rows into BOTH the database and the cache.
 */

/** The cache collection name for this user's saved places. */
const KIND = 'locations'

/** The DB read — the source of truth every cache path falls back to. */
async function loadLocationRows(uid: string): Promise<SavedLocation[]> {
  await ensureSchema()
  return db.savedLocation.findMany({
    where: { userId: uid },
    orderBy: { createdAt: 'desc' },
    take: MAX_PLACES,
  })
}

function decryptPlaces(rows: SavedLocation[]) {
  return rows.map((r) => ({ id: r.id, label: decryptField(r.label) || 'Saved place', lat: r.lat, lon: r.lon }))
}

/** Post-mutation write-through: fresh rows land in DB (already done) + cache. */
async function syncLocationCache(uid: string): Promise<void> {
  try {
    const rows = await loadLocationRows(uid)
    await writeUserCache(uid, KIND, rows)
  } catch {
    await invalidateUserCache(uid, KIND)
  }
}

/**
 * GET /api/locations — the signed-in user's saved places (labels decrypted).
 * 401 { code: 'auth_required' } when not signed in. `?refresh=hard` forces
 * the database read even while the Redis copy still has TTL left.
 */
export async function GET(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in to keep your saved places.', code: 'auth_required' }, { status: 401 })
  }
  const hard = req.nextUrl.searchParams.get('refresh') === 'hard'
  try {
    const read = await readUserCache(session.uid, KIND, () => loadLocationRows(session.uid), { hard })
    return NextResponse.json({ places: decryptPlaces(read.value) })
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
    await syncLocationCache(session.uid)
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
    await syncLocationCache(session.uid)
    return NextResponse.json({ ok: res.count > 0 })
  } catch (e) {
    console.error('[locations/DELETE]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Could not remove the place right now.' }, { status: 500 })
  }
}
