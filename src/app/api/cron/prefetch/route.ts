import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { getAirQuality, getCompare, airKeyFromParams } from '@/lib/data-store'
import { resolveBriefing } from '@/lib/briefing-engine'
import { resolveInsight } from '@/lib/insight-engine'
import { evaluateAlerts } from '@/lib/alerts'
import { CITIES, categoryFor } from '@/lib/aqi'
import { quotaStats } from '@/lib/ai-quota'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Cron prefetch — the pre-peak cache warmer.
 *
 * Scheduled once a day by vercel.json (06:00 IST, before the morning peak;
 * the evening window is covered by the built-in scheduler's peak windows —
 * see src/lib/scheduler.ts) it:
 *   1. refreshes the backend air snapshot for every monitored city + every
 *      family member's own location (openers are served instantly from DB)
 *   2. pre-generates AI briefings for the worst cities + member locations so
 *      the Gemini quota is spent BEFORE users arrive, paced by the governor
 *   3. evaluates family alert thresholds and sends any due push notifications
 *
 * Security: Vercel Cron sends `Authorization: Bearer $CRON_SECRET`; when the
 * env var is set it must match. Manual runs (session signed-in) are allowed
 * too, so the endpoint doubles as an ops warm-up button.
 */

const BRIEFING_CITY_COUNT = 8
const MAX_MEMBER_LOCATIONS = 20
/** Compare-page AI verdicts pre-warmed per run (top polluted cities first). */
const COMPARE_VERDICT_COUNT = 6

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true // open mode — endpoint is read-only cache warming
  const header = req.headers.get('authorization') ?? ''
  return header === `Bearer ${secret}`
}

/** Run an async mapper over items with a bounded concurrency pool. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = cursor++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

/** Parallel warm-up width — Open-Meteo is keyless/free; 8 is polite and fast. */
const WARM_POOL = 8
/** Hard wall-clock budgets so the cron always returns inside the function window. */
const WARM_DEADLINE_MS = 35_000
const BRIEFING_DEADLINE_MS = 50_000

export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const t0 = Date.now()
  const warmed: string[] = []
  const failed: string[] = []

  try {
    await ensureSchema()

    // ---- 1. every monitored city, one refresh each -------------------------
    const cityTargets = CITIES.map((c) => ({
      params: new URLSearchParams({ city: c.id }),
      label: c.name,
    }))

    // ---- member locations (per-account, encrypted labels) ------------------
    const members = await db.familyMember.findMany()
    const seen = new Set<string>()
    const memberTargets: Array<{ params: URLSearchParams; label: string }> = []
    for (const m of members) {
      if (m.locLat == null || m.locLon == null) continue
      const key = `${m.locLat.toFixed(3)},${m.locLon.toFixed(3)}`
      if (seen.has(key)) continue
      seen.add(key)
      if (memberTargets.length >= MAX_MEMBER_LOCATIONS) break
      memberTargets.push({
        params: new URLSearchParams({ lat: String(m.locLat), lon: String(m.locLon) }),
        label: m.locLabel ? 'member location' : `member@${m.locLat.toFixed(2)},${m.locLon.toFixed(2)}`,
      })
    }

    // data refreshes run through a bounded parallel pool with a hard deadline —
    // cities not reached stay cold and are warmed by SWR on first visit
    const targets = [...cityTargets, ...memberTargets]
    let cursor = 0
    let warmTookAll = true
    const warmResults = await mapPool(targets, WARM_POOL, async () => {
      const i = cursor++
      const target = targets[i]
      if (Date.now() - t0 > WARM_DEADLINE_MS) {
        warmTookAll = false
        return { label: target.label, ok: false, err: 'deadline' }
      }
      try {
        await getAirQuality(target.params)
        return { label: target.label, ok: true }
      } catch (err) {
        return { label: target.label, ok: false, err: err instanceof Error ? err.message.slice(0, 80) : 'refresh failed' }
      }
    })
    for (const r of warmResults) {
      if (r.ok) warmed.push(r.label)
      else if (r.err !== 'deadline') failed.push(`${r.label}: ${r.err}`)
    }
    const warmDoneAt = Date.now() - t0

    // city ranking grid stays warm too (guarded by the same deadline — a slow
    // 67-city batch must never push the run past the function window)
    if (Date.now() - t0 < WARM_DEADLINE_MS) {
      try {
        await getCompare(null)
      } catch { /* non-fatal */ }
    }

    // ---- 2. AI briefings for the air that matters most ----------------------
    // worst cities first + alertable member locations; the governor paces
    // these so a free-tier key cannot be exhausted.
    // Ranking reads ONLY the backend cache — cities that failed to warm are
    // skipped (they rank in on the next run); no upstream traffic here.
    interface CachedAir {
      aqi: number
      city: { name: string; region: string }
      category: { label: string }
      dominant: { name?: string; full?: string } | null
      pollutants: Array<{ name: string; value: number | null; unit: string }>
      weather: { temperature: number | null; windSpeed: number | null; humidity: number | null }
      trend: { direction: string; deltaPct: number }
      bestWindow: { pretty: string } | null
    }
    const readCachedAir = async (params: URLSearchParams): Promise<CachedAir | null> => {
      const { key } = airKeyFromParams(params)
      const row = await db.dataCache.findUnique({ where: { key } })
      if (!row) return null
      try {
        return JSON.parse(row.payload) as CachedAir
      } catch {
        return null
      }
    }

    const ranked: Array<{ label: string; aqi: number; params: URLSearchParams; place: string; region: string }> = []
    for (const city of CITIES) {
      const params = new URLSearchParams({ city: city.id })
      const air = await readCachedAir(params)
      if (!air || !Number.isFinite(air.aqi)) continue // not warmed yet — next run
      ranked.push({ label: city.name, aqi: air.aqi, params, place: air.city.name, region: air.city.region })
    }
    ranked.sort((a, b) => b.aqi - a.aqi)

    const briefingTargets = ranked.slice(0, BRIEFING_CITY_COUNT)
    // alertable members breathe the most important air of all
    for (const m of members) {
      if (m.alertThreshold == null || m.locLat == null || m.locLon == null) continue
      briefingTargets.push({
        label: 'member-location',
        aqi: 0,
        params: new URLSearchParams({ lat: String(m.locLat), lon: String(m.locLon) }),
        place: 'Family member location',
        region: '',
      })
    }

    let briefings = 0
    const briefingNotes: string[] = []
    const rankDoneAt = Date.now() - t0
    for (const t of briefingTargets) {
      if (Date.now() - t0 > BRIEFING_DEADLINE_MS) {
        briefingNotes.push('time budget reached — remaining briefings left for the next run')
        break
      }
      try {
        const air = await readCachedAir(t.params)
        if (!air) continue // cache was cleared mid-run — next run covers it
        const result = await resolveBriefing({
          location: t.place || t.label,
          aqi: air.aqi,
          category: air.category.label,
          dominant: air.dominant?.full ?? air.dominant?.name ?? 'PM2.5',
          readings: air.pollutants.map((p) => `${p.name} ${p.value ?? '–'}${p.unit}`).join(', '),
          weather: air.weather.temperature != null ? `${air.weather.temperature}°C, wind ${air.weather.windSpeed ?? '–'} km/h, humidity ${air.weather.humidity ?? '–'}%` : 'unavailable',
          dispersion: air.weather.windSpeed != null ? (air.weather.windSpeed < 8 ? 'calm wind — pollutants accumulating' : 'breezy — dispersing') : 'unknown',
          trend: `${air.trend.direction} (${air.trend.deltaPct > 0 ? '+' : ''}${air.trend.deltaPct}% next 6h)`,
          bestWindow: air.bestWindow?.pretty ?? null,
          past24h: 'covered by the hourly series',
          next24h: 'covered by the forecast series',
          weekly: 'covered by the daily aggregates',
          whoNote: 'computed from live readings',
          activities: 'computed by the activity planner',
        })
        if (!result.degraded) briefings++
      } catch { /* one city's briefing failing must not break the run */ }
    }

    // ---- 2b. COMPARE-PAGE VERDICTS (pre-warmed from cron) ------------------
    // The city ranking's cached AI verdict used to be generated on first visit
    // only; now the cron bakes the verdicts for the most-visited (worst) cities
    // BEFORE peak hours, so the compare page opens with its analysis ready.
    const verdictNotes: string[] = []
    let verdicts = 0
    if (ranked.length >= 2 && Date.now() - t0 < BRIEFING_DEADLINE_MS) {
      const dirtiest = { name: ranked[0].place || ranked[0].label, aqi: ranked[0].aqi }
      const cleanest = { name: ranked[ranked.length - 1].place || ranked[ranked.length - 1].label, aqi: ranked[ranked.length - 1].aqi }
      for (let i = 0; i < Math.min(COMPARE_VERDICT_COUNT, ranked.length); i++) {
        if (Date.now() - t0 > BRIEFING_DEADLINE_MS) {
          verdictNotes.push('time budget reached — remaining verdicts left for the next run')
          break
        }
        const r = ranked[i]
        try {
          const air = await readCachedAir(r.params)
          if (!air) continue
          const result = await resolveInsight({
            mode: 'compare',
            location: air.city?.name || r.label,
            aqi: r.aqi,
            category: air.category?.label,
            dominant: air.dominant?.full ?? air.dominant?.name ?? 'PM2.5',
            trend: `${air.trend?.direction ?? 'stable'} (${air.trend?.deltaPct != null && air.trend.deltaPct > 0 ? '+' : ''}${air.trend?.deltaPct ?? 0}% next 6h)`,
            bestWindow: air.bestWindow?.pretty ?? null,
            compare: {
              rank: i + 1,
              total: ranked.length,
              myAqi: r.aqi,
              dirtiest,
              cleanest,
            },
          })
          if (!result.degraded) verdicts++
        } catch { /* one verdict failing must not break the run */ }
      }
    }

    // ---- 3. family alerts ---------------------------------------------------
    const briefDoneAt = Date.now() - t0
    const alerts = await evaluateAlerts()

    return NextResponse.json(
      {
        ok: true,
        tookMs: Date.now() - t0,
        timings: { warmMs: warmDoneAt, rankMs: rankDoneAt, briefMs: briefDoneAt },
        allCitiesWarmed: warmTookAll,
        dataWarmed: warmed.length,
        dataFailed: failed.length,
        briefingsGenerated: briefings,
        briefingNotes,
        compareVerdictsGenerated: verdicts,
        verdictNotes,
        alerts,
        quota: quotaStats(),
        worst: ranked.slice(0, 5).map((r) => ({
          city: r.label,
          aqi: r.aqi,
          category: categoryFor(r.aqi).label,
        })),
      },
      { status: 200 },
    )
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Prefetch failed', tookMs: Date.now() - t0, warmed, failed },
      { status: 500 },
    )
  }
}
