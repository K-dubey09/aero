import { NextRequest, NextResponse } from 'next/server'
import { callServiceHealed } from '@/lib/service-proxy'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

interface GeoResult {
  id: string
  name: string
  region: string
  country: string
  lat: number
  lon: number
  population: number
  kind: string
}

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim()
  if (!q) return NextResponse.json({ results: [] })
  try {
    const { body } = await callServiceHealed<{ results?: GeoResult[]; error?: string }>(
      `/geocode?q=${encodeURIComponent(q)}`,
      { timeoutMs: 8000 },
    )
    if (body.error) return NextResponse.json({ error: body.error }, { status: 502 })
    return NextResponse.json({ results: body.results ?? [] })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Location search failed' },
      { status: 502 },
    )
  }
}
