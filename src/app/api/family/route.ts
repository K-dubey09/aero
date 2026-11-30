import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { getSessionUser } from '@/lib/auth'
import { decryptField, encryptField } from '@/lib/crypto'
import { invalidateUserCache, readUserCache, writeUserCache } from '@/lib/user-cache'
import { deleteFamilyNotes, queueFamilyNoteEmbed } from '@/lib/rag'
import type { FamilyMember } from '@prisma/client'

export const dynamic = 'force-dynamic'

/**
 * Family CRUD — PRIVATE PER ACCOUNT.
 *
 * Every method requires a signed-in session; every query is scoped by the
 * session's userId, so no account can ever read, edit or even enumerate
 * another account's family. Personal fields (name, health conditions,
 * outdoor habits, member location label) are AES-256-GCM encrypted at rest.
 *
 * v4.9 user-cache contract (src/lib/user-cache.ts): the DATABASE stays the
 * single source of truth and rows are written ONLY by these user-driven
 * mutations — a read or a page reload never mutates anything. Reads are
 * served through the shared Redis tier (24 h retention, ciphertext rows
 * ONLY — decryption happens here, per request, so the cache never holds
 * plaintext personal data). `GET ?refresh=hard` bypasses the Redis copy and
 * re-reads the database even while the cached copy still has TTL left, then
 * repopulates it. Every successful mutation writes the fresh rows into BOTH
 * the database and the cache, so every surface agrees immediately.
 */

const AGE_GROUPS = ['child', 'teen', 'adult', 'senior']
const CONDITIONS = ['asthma', 'lung', 'heart', 'pregnancy', 'allergy']

/** The cache collection name for this user's family rows. */
const KIND = 'family'

function authRequired(): NextResponse {
  return NextResponse.json(
    { error: 'Sign in to manage your family shield.', code: 'auth_required' },
    { status: 401 },
  )
}

function parseConditions(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((c) => CONDITIONS.includes(String(c)))
  return []
}

function parseOutdoorHours(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 2
  return Math.max(0, Math.min(8, Math.round(n)))
}

/** Member-specific AQI alert threshold: 50-500, or null to disable alerts. */
function parseAlertThreshold(raw: unknown): number | null {
  if (raw === null || raw === '' || raw === undefined) return null
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  return Math.max(50, Math.min(500, Math.round(n)))
}

function parseMemberLocation(raw: { locLabel?: unknown; locLat?: unknown; locLon?: unknown }):
  { locLabel: string; locLat: number | null; locLon: number | null } | null {
  const lat = Number(raw.locLat)
  const lon = Number(raw.locLon)
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
  const label = typeof raw.locLabel === 'string' ? raw.locLabel.trim().slice(0, 80) : ''
  if (!hasCoords) {
    if (raw.locLabel === '' || raw.locLabel == null) return { locLabel: '', locLat: null, locLon: null } // cleared
    return null // label without valid coords is rejected
  }
  return { locLabel: label || 'Their location', locLat: Math.round(lat * 10000) / 10000, locLon: Math.round(lon * 10000) / 10000 }
}

function dbUnavailable(): NextResponse {
  // SQLite may be missing/unwritable on ephemeral hosts — fail soft, keep the UI alive
  return NextResponse.json(
    {
      error: 'Family data is unavailable on this deployment (SQLite). Configure TURSO_DATABASE_URL and run `npm run db:push`, or deploy on a host with persistent disk.',
    },
    { status: 503 },
  )
}

/** The DB read — the source of truth every cache path falls back to. */
async function loadFamilyRows(uid: string): Promise<FamilyMember[]> {
  await ensureSchema()
  return db.familyMember.findMany({
    where: { userId: uid },
    orderBy: { createdAt: 'asc' },
  })
}

/** Decryption happens at serve time — cached rows stay ciphertext. */
function decryptMembers(rows: FamilyMember[]) {
  return rows.map((m) => ({
    id: m.id,
    name: decryptField(m.name) || 'Member',
    ageGroup: m.ageGroup,
    conditions: decryptField(m.conditions),
    outdoorHabits: decryptField(m.outdoorHabits),
    outdoorHours: m.outdoorHours,
    locLabel: m.locLabel ? decryptField(m.locLabel) : '',
    locLat: m.locLat,
    locLon: m.locLon,
    alertThreshold: m.alertThreshold ?? null,
  }))
}

/** Post-mutation write-through: fresh rows land in DB (already done) + cache. */
async function syncFamilyCache(uid: string): Promise<void> {
  try {
    const rows = await loadFamilyRows(uid)
    await writeUserCache(uid, KIND, rows)
  } catch {
    // read-back failed — drop the cached copy so the next read re-loads the DB
    await invalidateUserCache(uid, KIND)
  }
}

export async function GET(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) return authRequired()
  // refresh=hard → bypass the Redis copy even when its TTL has not expired:
  // the DB answers, then the cache is repopulated (user-data hard-refresh
  // semantics, deliberately unlike the air-data hard refresh which re-pulls
  // the upstream)
  const hard = req.nextUrl.searchParams.get('refresh') === 'hard'
  try {
    const read = await readUserCache(session.uid, KIND, () => loadFamilyRows(session.uid), { hard })
    return NextResponse.json({ members: decryptMembers(read.value) })
  } catch (e) {
    // DB outage ≠ "no members": an empty success would silently wipe the
    // family shield — answer 503 so the client can distinguish the states
    console.error('[family/GET]', e instanceof Error ? e.message : e)
    return dbUnavailable()
  }
}

export async function POST(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) return authRequired()
  const body = await req.json().catch(() => null)
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return NextResponse.json({ error: 'Name is required' }, { status: 400 })
  }
  const loc = parseMemberLocation(body)
  if (loc == null) {
    return NextResponse.json({ error: 'Member location needs valid coordinates (or clear it).' }, { status: 400 })
  }
  try {
    await ensureSchema()
    const ageGroup = AGE_GROUPS.includes(body.ageGroup) ? body.ageGroup : 'adult'
    const conditions = parseConditions(body.conditions)
    const member = await db.familyMember.create({
      data: {
        userId: session.uid,
        name: encryptField(body.name.trim().slice(0, 40)),
        ageGroup,
        conditions: encryptField(conditions.join(',')),
        outdoorHabits: encryptField(typeof body.outdoorHabits === 'string' ? body.outdoorHabits.slice(0, 120) : ''),
        outdoorHours: parseOutdoorHours(body.outdoorHours),
        locLabel: loc.locLabel ? encryptField(loc.locLabel) : null,
        locLat: loc.locLat,
        locLon: loc.locLon,
        alertThreshold: parseAlertThreshold(body.alertThreshold),
      },
    })
    await syncFamilyCache(session.uid)
    // v4.11: the owner's RAG family-note chunk is refreshed from the SERVER-SIDE
    // DB row (never from client-supplied context) — the per-user cluster the
    // SLM retrieves stays in lock-step with the roster.
    void queueFamilyNoteEmbed(session.uid, {
      id: member.id,
      name: body.name.trim().slice(0, 40),
      ageGroup,
      conditions: conditions.join(','),
      outdoorHours: member.outdoorHours,
      locLabel: loc.locLabel,
    }).catch(() => undefined)
    return NextResponse.json(
      {
        member: {
          id: member.id,
          name: body.name.trim().slice(0, 40),
          ageGroup,
          conditions: conditions.join(','),
          outdoorHabits: typeof body.outdoorHabits === 'string' ? body.outdoorHabits.slice(0, 120) : '',
          outdoorHours: member.outdoorHours,
          locLabel: loc.locLabel,
          locLat: loc.locLat,
          locLon: loc.locLon,
          alertThreshold: member.alertThreshold ?? null,
        },
      },
      { status: 201 },
    )
  } catch (e) {
    console.error('[family/POST]', e instanceof Error ? e.message : e)
    return dbUnavailable()
  }
}

export async function PUT(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) return authRequired()
  const body = await req.json().catch(() => null)
  if (!body || typeof body.id !== 'string') {
    return NextResponse.json({ error: 'id is required' }, { status: 400 })
  }
  const loc = parseMemberLocation(body)
  if (loc == null) {
    return NextResponse.json({ error: 'Member location needs valid coordinates (or clear it).' }, { status: 400 })
  }
  try {
    await ensureSchema()
    // ownership first: a member id from another account is simply not found
    const owned = await db.familyMember.findFirst({ where: { id: body.id, userId: session.uid } })
    if (!owned) return NextResponse.json({ error: 'Member not found' }, { status: 404 })

    const data: Record<string, string | number | null> = {}
    if (typeof body.name === 'string' && body.name.trim()) data.name = encryptField(body.name.trim().slice(0, 40))
    if (AGE_GROUPS.includes(body.ageGroup)) data.ageGroup = body.ageGroup
    if (body.conditions !== undefined) data.conditions = encryptField(parseConditions(body.conditions).join(','))
    if (typeof body.outdoorHabits === 'string') data.outdoorHabits = encryptField(body.outdoorHabits.slice(0, 120))
    if (body.outdoorHours !== undefined) data.outdoorHours = parseOutdoorHours(body.outdoorHours)
    if (body.locLabel !== undefined || body.locLat !== undefined) {
      data.locLabel = loc.locLabel ? encryptField(loc.locLabel) : null
      data.locLat = loc.locLat
      data.locLon = loc.locLon
    }
    if (body.alertThreshold !== undefined) data.alertThreshold = parseAlertThreshold(body.alertThreshold)
    await db.familyMember.update({ where: { id: body.id }, data })
    await syncFamilyCache(session.uid)
    // v4.11: re-embed the owner's family-note from the UPDATED server-side row
    try {
      const fresh = await db.familyMember.findFirst({ where: { id: body.id, userId: session.uid } })
      if (fresh) {
        void queueFamilyNoteEmbed(session.uid, {
          id: fresh.id,
          name: decryptField(fresh.name),
          ageGroup: fresh.ageGroup,
          conditions: decryptField(fresh.conditions),
          outdoorHours: fresh.outdoorHours,
          locLabel: fresh.locLabel ? decryptField(fresh.locLabel) : null,
        }).catch(() => undefined)
      }
    } catch { /* the cluster refreshes on the next mutation */ }
    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[family/PUT]', e instanceof Error ? e.message : e)
    return dbUnavailable()
  }
}

export async function DELETE(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) return authRequired()
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 })
  try {
    await ensureSchema()
    // deleteMany scoped by owner — ids from other accounts are no-ops
    const res = await db.familyMember.deleteMany({ where: { id, userId: session.uid } })
    await syncFamilyCache(session.uid)
    // v4.11: the vector cluster must never outlive its owner's data
    if (res.count > 0) await deleteFamilyNotes(session.uid, id).catch(() => undefined)
    return NextResponse.json({ ok: res.count > 0 })
  } catch (e) {
    console.error('[family/DELETE]', e instanceof Error ? e.message : e)
    return dbUnavailable()
  }
}
