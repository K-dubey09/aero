import { NextRequest, NextResponse } from 'next/server'
import { callServiceHealed } from '@/lib/service-proxy'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

interface CompareRow {
  id: string; name: string; region: string; lat: number; lon: number
  aqi: number; category: { label: string; hex: string }
  dominant: string | null; pm25: number | null; pm10: number | null
}

export async function GET(req: NextRequest) {
  const ids = req.nextUrl.searchParams.get('ids')
  const qs = ids ? `?ids=${encodeURIComponent(ids)}` : ''
  try {
    const { status, body } = await callServiceHealed<{ cities?: CompareRow[]; error?: string }>(`/compare${qs}`)
    if (body.error) return NextResponse.json({ error: body.error }, { status: 502 })
    return NextResponse.json({ cities: body.cities ?? [] }, { status })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Failed to compare cities' },
      { status: 502 },
    )
  }
}
