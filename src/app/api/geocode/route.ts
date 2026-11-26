import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { getGeocode } from '@/lib/data-store'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim()
  if (!q) return NextResponse.json({ results: [] })
  try {
    // geocoding is cached 24 h in the backend store; stale answers are served
    // instantly while the refresh happens after the response
    const { value } = await getGeocode(q, (fn) => after(fn))
    return NextResponse.json({ results: value.results })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Location search failed' },
      { status: 502 },
    )
  }
}
