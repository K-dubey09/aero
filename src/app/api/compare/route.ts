import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { getCompare } from '@/lib/data-store'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const ids = req.nextUrl.searchParams.get('ids')
  try {
    // backend cache first — Open-Meteo is only awaited on a cold grid
    const { value: cities } = await getCompare(ids, (fn) => after(fn))
    return NextResponse.json({ cities }, { status: 200 })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Failed to compare cities' },
      { status: 502 },
    )
  }
}
