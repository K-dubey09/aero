import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { getGeocode } from '@/lib/data-store'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Edge-cache (v4.11): place-name lookups are public and slow-changing — the
 *  CDN answers repeat queries per URL in milliseconds; the backend store's
 *  24 h TTL keeps working underneath. */
const EDGE_CACHE = 'public, max-age=0, s-maxage=600, stale-while-revalidate=1800'

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim()
  if (!q) return NextResponse.json({ results: [] }, { headers: { 'Cache-Control': 'no-store' } })
  try {
    // geocoding is cached 24 h in the backend store; stale answers are served
    // instantly while the refresh happens after the response
    const { value } = await getGeocode(q, (fn) => after(fn))
    return NextResponse.json({ results: value.results }, { headers: { 'Cache-Control': EDGE_CACHE } })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Location search failed' },
      { status: 502 },
    )
  }
}
