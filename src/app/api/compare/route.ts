import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { getCompare, getAirQuality } from '@/lib/data-store'
import { rankFor, nearestCity } from '@/lib/aqi'
import { parseUserPoint } from '@/lib/parse-user-point'
import type { AirQualityData, CompareSnapshot, CompareYou } from '@/lib/airq-types'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Edge-cache policy (v4.11): the whole snapshot is place-derived (the "you"
 * block comes from the request's own coordinates, never from a session or a
 * cookie), so the CDN may share responses per URL — repeat loads of the same
 * coordinates are answered at the edge in milliseconds while the three-tier
 * store keeps serving underneath. Response bodies embed their own observation
 * instants, so a cached copy stays honest about its age.
 */
const EDGE_CACHE = 'public, max-age=0, s-maxage=180, stale-while-revalidate=420'

/**
 * City-comparison snapshot — ONE atomic response.
 *
 * Data-integrity contract (v4.7):
 *  1. The city list comes from the shared backend sweep cache (official CPCB
 *     ground values where available, CAMS model estimates otherwise).
 *  2. The user's reading comes through the SAME read path and cache as the
 *     dashboard gauge (station-first), so `you.aqi` always equals the number
 *     on the dashboard.
 *  3. The rank is computed SERVER-SIDE by VALUE with the shared rankFor()
 *     rule — never by matching the user's id inside the list — so "#30 of 67
 *     at 314 while #1 reads 288" is impossible by construction.
 *  4. Every part of the response carries its observation instant, and the UI
 *     labels the data source (ground monitor vs model estimate) instead of
 *     implying everything is a live CPCB monitor.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const ids = sp.get('ids')

  // the user's exact point — the same cell the dashboard reads for this place.
  // The parser is pure + unit-tested (parse-user-point.ts): a missing/blank
  // param never becomes 0, so no phantom user at (0,0) can invent a bogus
  // "you" rank or cache a fake place.
  const user = parseUserPoint(sp.get('userLat'), sp.get('userLon'))

  try {
    // backend cache first — upstream is only awaited on a cold grid
    const { value: cities } = await getCompare(ids, (fn) => after(fn))
    const updatedAt = new Date().toISOString()

    if (!user) {
      const observedAt = cities.find((c) => c.observedAt)?.observedAt ?? null
      return NextResponse.json(
        { cities, you: null, observedAt, updatedAt } satisfies CompareSnapshot,
        { status: 200, headers: { 'Cache-Control': EDGE_CACHE } },
      )
    }

    // the user's own reading: ONE dashboard read path (same cache, same
    // station-first merge, same source transparency as the gauge card).
    // Narrow shape: only the fields the rank block needs (the full dashboard
    // payload is analytics-enriched one layer up, at /api/air-quality).
    const params = new URLSearchParams({ lat: String(user.lat), lon: String(user.lon) })
    const { value: mineRaw } = await getAirQuality(params, (fn) => after(fn))
    const mine = mineRaw as Pick<AirQualityData, 'aqi' | 'localTime' | 'dataStatus' | 'source'>

    const you: CompareYou = {
      aqi: mine.aqi,
      rank: rankFor(mine.aqi, cities),
      total: cities.length,
      cityId: nearestCity(user.lat, user.lon).city.id,
      source: mine.source?.kind === 'station' ? 'cpcb-ground' : 'model',
      observedAt: mine.source?.observedAt ?? mine.localTime ?? null,
      dataStatus: mine.dataStatus ?? 'ok',
    }
    const observedAt = you.observedAt ?? cities.find((c) => c.observedAt)?.observedAt ?? null

    return NextResponse.json(
      { cities, you, observedAt, updatedAt } satisfies CompareSnapshot,
      { status: 200, headers: { 'Cache-Control': EDGE_CACHE } },
    )
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Failed to compare cities' },
      { status: 502 },
    )
  }
}
