/**
 * @module scheduler/runners
 * The four background job runners: aqi-refresh (staggered, budget-capped
 * refresh of recently served places, a rotating city slice and member
 * locations, then family alert evaluation), ai-briefings and ai-verdicts
 * (governor-paced warm-ups from the DB-cached worst-first ranking, hard caps
 * on fresh AI generations) and weekly-digest. Each returns a JSON-able
 * summary for the tick report; failures are caught per item, never fatal.
 */

import { db } from '../db'
import { hotKeyList } from '../kv-cache'
import { airKeyFromParams, getAirQuality, refreshKey } from '../data-store'
import { CITIES, categoryFor } from '../aqi'
import { evaluateAlerts } from '../alerts'
import { resolveBriefing } from '../briefing-engine'
import { resolveInsight } from '../insight-engine'
import { runWeeklyDigest } from '../weekly-digest'
import { quotaStats } from '../ai-quota'
import { readJobState } from './jobs'

/* ------------------------------------------------------------ pure slice math */

/**
 * Which slice of the city network does run #`runIndex` refresh? Pure.
 * Consecutive runs walk the whole list: ceil(total/count) runs cover every
 * city exactly once (wrap-around included).
 */
export function citySlice(total: number, count: number, runIndex: number): { start: number; picked: number[] } {
  if (total <= 0 || count <= 0) return { start: 0, picked: [] }
  const laps = Math.ceil(total / count)
  const start = ((runIndex % laps) * count) % total
  const picked: number[] = []
  const n = Math.min(count, total)
  for (let i = 0; i < n; i++) picked.push((start + i) % total)
  return { start, picked }
}

/* ------------------------------------------------------------ runners */

/** Polite pacing between upstream touches — never a burst. */
const STAGGER_MS = 150
/** Never spend more than this inside one aqi-refresh run. */
const REFRESH_BUDGET_MS = 22_000
const MAX_HOT_KEYS = 10 // recently served places — freshest first priority
const CITY_SLICE = 15 // rotating: 5 runs × 12 min ≈ full 70-city network hourly
const MAX_MEMBER_LOCS = 12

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

/** Read a ranked (worst-first) view of the monitored network from the DB ONLY. */
async function rankedFromCache(): Promise<Array<{ label: string; aqi: number; params: URLSearchParams; air: CachedAir }>> {
  const ranked: Array<{ label: string; aqi: number; params: URLSearchParams; air: CachedAir }> = []
  for (const city of CITIES) {
    const params = new URLSearchParams({ city: city.id })
    const { key } = airKeyFromParams(params)
    try {
      const row = await db.dataCache.findUnique({ where: { key } })
      if (!row) continue
      const air = JSON.parse(row.payload) as CachedAir
      if (!air || !Number.isFinite(air.aqi)) continue
      ranked.push({ label: city.name, aqi: air.aqi, params, air })
    } catch { /* skip malformed rows — they rank in on a later run */ }
  }
  ranked.sort((a, b) => b.aqi - a.aqi)
  return ranked
}

export async function runAqiRefresh(): Promise<Record<string, unknown>> {
  const t0 = Date.now()
  const refreshed: string[] = []
  const failed: string[] = []
  const state = await readJobState('aqi-refresh')

  // 1. recently served places — the ones users are actually looking at
  const hot = hotKeyList().filter((k) => k.startsWith('data:'))
  for (const key of hot.slice(0, MAX_HOT_KEYS)) {
    if (Date.now() - t0 > REFRESH_BUDGET_MS) break
    try {
      if (await refreshKey(key)) refreshed.push(key)
    } catch {
      failed.push(key)
    }
    await new Promise((r) => setTimeout(r, STAGGER_MS))
  }

  // 2. rotating slice of the monitored city network — consecutive runs cover
  //    the full list; nothing ever waits more than ~an hour for freshness
  const { start, picked } = citySlice(CITIES.length, CITY_SLICE, state.runs)
  for (const idx of picked) {
    if (Date.now() - t0 > REFRESH_BUDGET_MS) break
    const city = CITIES[idx]
    try {
      await getAirQuality(new URLSearchParams({ city: city.id }))
      refreshed.push(`city:${city.id}`)
    } catch {
      failed.push(`city:${city.id}`)
    }
    await new Promise((r) => setTimeout(r, STAGGER_MS))
  }

  // 3. member locations — the air that powers personal alerts
  const members = await db.familyMember.findMany()
  const seen = new Set<string>()
  let memberCount = 0
  for (const m of members) {
    if (m.locLat == null || m.locLon == null) continue
    if (memberCount >= MAX_MEMBER_LOCS) break
    const k = `${m.locLat.toFixed(2)},${m.locLon.toFixed(2)}`
    if (seen.has(k)) continue
    seen.add(k)
    if (Date.now() - t0 > REFRESH_BUDGET_MS) break
    try {
      await getAirQuality(new URLSearchParams({ lat: String(m.locLat), lon: String(m.locLon) }))
      refreshed.push(`member:${k}`)
      memberCount++
    } catch {
      failed.push(`member:${k}`)
    }
    await new Promise((r) => setTimeout(r, STAGGER_MS))
  }

  // 4. family alerts on the fresh snapshots (threshold + predictive + Telegram fallback)
  const alerts = await evaluateAlerts()

  return {
    hotRefreshed: hot.slice(0, MAX_HOT_KEYS).length,
    citySlice: { start, size: picked.length, network: CITIES.length },
    refreshed: refreshed.length,
    failed: failed.length,
    alerts,
    sampled: refreshed.slice(0, 8),
  }
}

/** Max FRESH (uncached) AI generations per run — the "subtle, staggered" rule. */
const MAX_FRESH_BRIEFINGS = 3
const MAX_FRESH_VERDICTS = 2
const AI_BUDGET_MS = 30_000

export async function runBriefings(): Promise<Record<string, unknown>> {
  const t0 = Date.now()
  const ranked = await rankedFromCache()
  const members = await db.familyMember.findMany()
  const alertable = members.filter(
    (m): m is typeof m & { alertThreshold: number; locLat: number; locLon: number } =>
      m.alertThreshold != null && m.locLat != null && m.locLon != null,
  )

  const targets: Array<{ params: URLSearchParams; air: CachedAir; place: string }> = ranked
    .slice(0, 8)
    .map((r) => ({ params: r.params, air: r.air, place: r.air.city?.name || r.label }))
  for (const m of alertable) {
    const params = new URLSearchParams({ lat: String(m.locLat), lon: String(m.locLon) })
    const { key } = airKeyFromParams(params)
    try {
      const row = await db.dataCache.findUnique({ where: { key } })
      if (!row) continue
      const air = JSON.parse(row.payload) as CachedAir
      if (air && Number.isFinite(air.aqi)) targets.push({ params, air, place: 'Family member location' })
    } catch { /* skip */ }
  }

  let fresh = 0
  let cached = 0
  let degraded = 0
  for (const t of targets) {
    if (fresh >= MAX_FRESH_BRIEFINGS || Date.now() - t0 > AI_BUDGET_MS) break
    try {
      const air = t.air
      const result = await resolveBriefing({
        location: air.city?.name || t.place,
        aqi: air.aqi,
        category: air.category?.label ?? categoryFor(air.aqi).label,
        dominant: air.dominant?.full ?? air.dominant?.name ?? 'PM2.5',
        readings: air.pollutants.map((p) => `${p.name} ${p.value ?? '–'}${p.unit}`).join(', '),
        weather: air.weather.temperature != null
          ? `${air.weather.temperature}°C, wind ${air.weather.windSpeed ?? '–'} km/h, humidity ${air.weather.humidity ?? '–'}%`
          : 'unavailable',
        dispersion: air.weather.windSpeed != null
          ? (air.weather.windSpeed < 8 ? 'calm wind — pollutants accumulating' : 'breezy — dispersing')
          : 'unknown',
        trend: `${air.trend.direction} (${air.trend.deltaPct > 0 ? '+' : ''}${air.trend.deltaPct}% next 6h)`,
        bestWindow: air.bestWindow?.pretty ?? null,
        past24h: 'covered by the hourly series',
        next24h: 'covered by the forecast series',
        weekly: 'covered by the daily aggregates',
        whoNote: 'computed from live readings',
        activities: 'computed by the activity planner',
      })
      if (result.cached) cached++
      else if (result.degraded) degraded++
      else fresh++
    } catch { /* one briefing failing must not break the run */ }
  }

  return {
    candidates: targets.length,
    fresh,
    cached,
    degraded,
    capped: fresh >= MAX_FRESH_BRIEFINGS,
    worst: ranked.slice(0, 3).map((r) => ({ city: r.air.city?.name ?? r.label, aqi: r.aqi })),
    quota: quotaStats(),
  }
}

export async function runVerdicts(): Promise<Record<string, unknown>> {
  const t0 = Date.now()
  const ranked = await rankedFromCache()
  if (ranked.length < 2) return { candidates: ranked.length, fresh: 0, cached: 0, reason: 'network not warmed yet' }

  const dirtiest = { name: ranked[0].air.city?.name || ranked[0].label, aqi: ranked[0].aqi }
  const cleanest = { name: ranked[ranked.length - 1].air.city?.name || ranked[ranked.length - 1].label, aqi: ranked[ranked.length - 1].aqi }

  let fresh = 0
  let cached = 0
  let degraded = 0
  for (let i = 0; i < Math.min(6, ranked.length); i++) {
    if (fresh >= MAX_FRESH_VERDICTS || Date.now() - t0 > AI_BUDGET_MS) break
    const r = ranked[i]
    try {
      const result = await resolveInsight({
        mode: 'compare',
        location: r.air.city?.name || r.label,
        aqi: r.aqi,
        category: r.air.category?.label,
        dominant: r.air.dominant?.full ?? r.air.dominant?.name ?? 'PM2.5',
        trend: `${r.air.trend?.direction ?? 'stable'} (${r.air.trend?.deltaPct != null && r.air.trend.deltaPct > 0 ? '+' : ''}${r.air.trend?.deltaPct ?? 0}% next 6h)`,
        bestWindow: r.air.bestWindow?.pretty ?? null,
        compare: {
          rank: i + 1,
          total: ranked.length,
          myAqi: r.aqi,
          dirtiest,
          cleanest,
        },
      })
      if (result.cached) cached++
      else if (result.degraded) degraded++
      else fresh++
    } catch { /* one verdict failing must not break the run */ }
  }

  return { candidates: Math.min(6, ranked.length), fresh, cached, degraded, capped: fresh >= MAX_FRESH_VERDICTS, quota: quotaStats() }
}

export async function runDigest(): Promise<Record<string, unknown>> {
  const result = await runWeeklyDigest()
  if (!result.ran && result.reason && !result.reason.startsWith('already')) {
    // nothing to do this week (e.g. zero members with locations) — still
    // mark the period complete so the scheduler stops retrying it
    return { ...result, marked: true }
  }
  return { ...result }
}
