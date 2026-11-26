import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { getAirQuality, refreshKey } from '@/lib/data-store'
import { hotKeyList } from '@/lib/kv-cache'
import { evaluateAlerts } from '@/lib/alerts'
import { CITIES } from '@/lib/aqi'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Background AQI refresh — the 10-15 minute heartbeat that keeps the backend
 * database current so users are ALWAYS served from our store (upstream APIs
 * are touched exactly once per place per period, by this job — not by users).
 *
 * Cadence: the built-in scheduler (see src/lib/scheduler.ts) runs this job
 * every 12 minutes, driven by an external pinger hitting /health or
 * /api/cron/tick — no GitHub Actions minutes needed. vercel.json + the
 * manual ops fire-drill (Actions tab) remain as backups. For every refreshed
 * snapshot the family alert engines (threshold + predictive) run on the
 * fresh data.
 *
 * Security: `Authorization: Bearer $CRON_SECRET` — required when the env var
 * is set.
 */
function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true // open mode — the endpoint only warms the cache
  const header = req.headers.get('authorization') ?? ''
  return header === `Bearer ${secret}`
}

const MAX_HOT_KEYS = 40 // recently served places first
const MAX_CITIES = 70 // then the monitored network
const MAX_MEMBERS = 24 // then every member's own location
const STAGGER_MS = 150 // polite pacing — never a burst
const DEADLINE_MS = 45_000

export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const t0 = Date.now()
  const refreshed: string[] = []
  const failed: string[] = []
  try {
    await ensureSchema()

    // 1. hot keys — the places users actually opened recently
    const hot = hotKeyList().filter((k) => k.startsWith('data:'))
    for (const key of hot.slice(0, MAX_HOT_KEYS)) {
      if (Date.now() - t0 > DEADLINE_MS) break
      try {
        if (await refreshKey(key)) refreshed.push(key)
      } catch {
        failed.push(key)
      }
      await new Promise((r) => setTimeout(r, STAGGER_MS))
    }

    // 2. the monitored city network
    for (const c of CITIES.slice(0, MAX_CITIES)) {
      if (Date.now() - t0 > DEADLINE_MS) break
      try {
        await getAirQuality(new URLSearchParams({ city: c.id }))
        refreshed.push(`city:${c.id}`)
      } catch {
        failed.push(`city:${c.id}`)
      }
      await new Promise((r) => setTimeout(r, STAGGER_MS))
    }

    // 3. member locations (encrypted coordinates)
    const members = await db.familyMember.findMany()
    const seen = new Set<string>()
    for (const m of members) {
      if (m.locLat == null || m.locLon == null) continue
      if (Date.now() - t0 > DEADLINE_MS) break
      const k = `${m.locLat.toFixed(2)},${m.locLon.toFixed(2)}`
      if (seen.has(k)) continue
      seen.add(k)
      try {
        await getAirQuality(new URLSearchParams({ lat: String(m.locLat), lon: String(m.locLon) }))
        refreshed.push(`member:${k}`)
      } catch {
        failed.push(`member:${k}`)
      }
      await new Promise((r) => setTimeout(r, STAGGER_MS))
    }

    // 4. family alerts run on the fresh snapshots (threshold + predictive)
    const alerts = await evaluateAlerts()

    return NextResponse.json(
      {
        ok: true,
        tookMs: Date.now() - t0,
        refreshed: refreshed.length,
        failed: failed.length,
        sampled: refreshed.slice(0, 12),
        alerts,
      },
      { status: 200 },
    )
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Refresh failed', tookMs: Date.now() - t0, refreshed: refreshed.length },
      { status: 500 },
    )
  }
}
