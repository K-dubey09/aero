import { NextRequest, NextResponse } from 'next/server'
import { db, ensureFamilySchema } from '@/lib/db'

export const dynamic = 'force-dynamic'

const AGE_GROUPS = ['child', 'teen', 'adult', 'senior']
const CONDITIONS = ['asthma', 'lung', 'heart', 'pregnancy', 'allergy']

function parseConditions(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((c) => CONDITIONS.includes(String(c)))
  return []
}

function parseOutdoorHours(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 2
  return Math.max(0, Math.min(8, Math.round(n)))
}

function dbUnavailable(): NextResponse {
  // SQLite may be missing/unwritable on ephemeral hosts — fail soft, keep the UI alive
  return NextResponse.json(
    {
      error: 'Family data is unavailable on this deployment (SQLite). Configure DATABASE_URL and run `npm run db:push`, or deploy on a host with persistent disk.',
    },
    { status: 503 },
  )
}

export async function GET() {
  try {
    const members = await db.familyMember.findMany({ orderBy: { createdAt: 'asc' } })
    return NextResponse.json({ members })
  } catch {
    return NextResponse.json({ members: [] })
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null)
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return NextResponse.json({ error: 'Name is required' }, { status: 400 })
  }
  try {
    await ensureFamilySchema()
    const ageGroup = AGE_GROUPS.includes(body.ageGroup) ? body.ageGroup : 'adult'
    const conditions = parseConditions(body.conditions)
    const member = await db.familyMember.create({
      data: {
        name: body.name.trim().slice(0, 40),
        ageGroup,
        conditions: conditions.join(','),
        outdoorHabits: typeof body.outdoorHabits === 'string' ? body.outdoorHabits.slice(0, 120) : '',
        outdoorHours: parseOutdoorHours(body.outdoorHours),
      },
    })
    return NextResponse.json({ member }, { status: 201 })
  } catch (e) {
    console.error('[family] database error:', e instanceof Error ? e.message : e)
    return dbUnavailable()
  }
}

export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null)
  if (!body || typeof body.id !== 'string') {
    return NextResponse.json({ error: 'id is required' }, { status: 400 })
  }
  try {
    await ensureFamilySchema()
    const data: Record<string, string | number> = {}
    if (typeof body.name === 'string' && body.name.trim()) data.name = body.name.trim().slice(0, 40)
    if (AGE_GROUPS.includes(body.ageGroup)) data.ageGroup = body.ageGroup
    if (body.conditions !== undefined) data.conditions = parseConditions(body.conditions).join(',')
    if (typeof body.outdoorHabits === 'string') data.outdoorHabits = body.outdoorHabits.slice(0, 120)
    if (body.outdoorHours !== undefined) data.outdoorHours = parseOutdoorHours(body.outdoorHours)
    const member = await db.familyMember.update({ where: { id: body.id }, data })
    return NextResponse.json({ member })
  } catch (e) {
    console.error('[family] database error:', e instanceof Error ? e.message : e)
    return dbUnavailable()
  }
}

export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 })
  try {
    await ensureFamilySchema()
    await db.familyMember.delete({ where: { id } })
    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[family] database error:', e instanceof Error ? e.message : e)
    return dbUnavailable()
  }
}
