/**
 * @module cpcb/official-aqi
 * The official CPCB National AQI computation: officialAqiFromRecords applies
 * the breakpoint-table sub-indices to one station's (or city-average's)
 * pollutant_avg values — max of sub-indices, CAPPED AT 500, never faking a
 * value from missing data — and cityAverageAqi averages every monitor of a
 * feed city into one labeled result. Identical math to CPCB's own AQI
 * calculator; depends only on ./aqi's breakpoint table.
 */

import { computeAqi, categoryForNullable, type PollutantKey } from '../aqi'
import { pollutantKeyFromId, normalizeConcentration, parseLastUpdateIst } from './mapping'
import type { CpcbRecord } from './feed'

// ------------------------------------------------------------------ official AQI

export interface OfficialPollutant {
  key: PollutantKey
  name: string
  /** feed concentration after unit normalization (CO in mg/m³) */
  avg: number
  subIndex: number | null
}

export interface OfficialAqi {
  /** CPCB National AQI, 0-500 — the scale India follows */
  aqi: number
  category: { label: string; hex: string }
  dominantKey: PollutantKey | null
  dominant: string | null
  /** station label, or a "city average of N monitors" note on fallback */
  station: string
  /** distance from the user's exact coords to the monitor, when pinned */
  stationKm: number | null
  city: string
  state: string
  stationCount: number
  /** feed last_update converted to an ISO instant */
  updatedAt: string | null
  fetchedAt: string
  scale: 'CPCB NAQI (India) — capped at 500'
  pollutants: OfficialPollutant[]
}

export const CPCB_POLLUTANT_NAMES: Record<PollutantKey, string> = {
  pm25: 'PM2.5', pm10: 'PM10', no2: 'NO2', so2: 'SO2', co: 'CO', o3: 'O3', nh3: 'NH3',
}

/**
 * Computes the official NAQI from one station's (or one city-average's)
 * pollutant_avg values using the CPCB breakpoint table. Max-of-sub-indices,
 * capped at 500 — identical math to CPCB's own AQI calculator.
 */
export function officialAqiFromRecords(
  records: CpcbRecord[],
  meta: { station: string; stationKm: number | null; city: string; state: string },
): OfficialAqi | null {
  if (!records.length) return null
  const readings: Partial<Record<PollutantKey, number>> = {}
  const perPollutant = new Map<PollutantKey, { avg: number; n: number }>()
  for (const r of records) {
    const key = pollutantKeyFromId(r.pollutantId)
    if (!key) continue
    const v = normalizeConcentration(key, r.avg)
    // multiple rows for the same pollutant (rare) → average them
    const acc = perPollutant.get(key) ?? { avg: 0, n: 0 }
    acc.avg += v; acc.n += 1
    perPollutant.set(key, acc)
  }
  for (const [key, acc] of perPollutant) readings[key] = acc.avg / acc.n

  const { aqi, dominant, subIndices } = computeAqi(readings)
  if (aqi == null) {
    // NO DATA: every pollutant_avg was 0/absent — never fake a value (missing
    // data must not become AQI 0 / "Good")
    return null
  }
  const cat = categoryForNullable(aqi)
  const updatedAt = records
    .map((r) => parseLastUpdateIst(r.lastUpdateRaw))
    .filter((s): s is string => s != null)
    .sort()[0] ?? null

  return {
    aqi: Math.min(500, Math.max(0, aqi)),
    category: { label: cat.label, hex: cat.hex },
    dominantKey: dominant,
    dominant: dominant ? CPCB_POLLUTANT_NAMES[dominant] : null,
    station: meta.station,
    stationKm: meta.stationKm,
    city: meta.city,
    state: meta.state,
    stationCount: 1,
    updatedAt,
    fetchedAt: new Date().toISOString(),
    scale: 'CPCB NAQI (India) — capped at 500',
    pollutants: [...perPollutant.entries()]
      .map(([key, acc]) => ({
        key,
        name: CPCB_POLLUTANT_NAMES[key],
        avg: Math.round((acc.avg / acc.n) * 10) / 10,
        subIndex: subIndices[key] ?? null,
      }))
      .sort((a, b) => (b.subIndex ?? 0) - (a.subIndex ?? 0)),
  }
}

/** City-average official AQI across every monitor of a feed city. */
export function cityAverageAqi(records: CpcbRecord[], city: string, state: string): OfficialAqi | null {
  if (!records.length) return null
  const stations = new Map<string, CpcbRecord[]>()
  for (const r of records) {
    const list = stations.get(r.station) ?? []
    list.push(r)
    stations.set(r.station, list)
  }
  const perStation = [...stations.values()]
    .map((rs) => officialAqiFromRecords(rs, { station: rs[0].station, stationKm: null, city, state }))
    .filter((x): x is OfficialAqi => x != null)
  if (!perStation.length) return null

  const mean = Math.round(perStation.reduce((s, x) => s + x.aqi, 0) / perStation.length)
  const cat = categoryForNullable(mean)
  const dominantTally = new Map<string, number>()
  for (const x of perStation) if (x.dominant) dominantTally.set(x.dominant, (dominantTally.get(x.dominant) ?? 0) + 1)
  const dominant = [...dominantTally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  const dominantKey = perStation.find((x) => x.dominant === dominant)?.dominantKey ?? null
  const updatedAt = perStation
    .map((x) => x.updatedAt)
    .filter((s): s is string => s != null)
    .sort()[0] ?? null

  // pollutant values averaged across monitors
  const acc = new Map<PollutantKey, { sum: number; n: number; sub: number; hasSub: boolean }>()
  for (const x of perStation) {
    for (const p of x.pollutants) {
      const a = acc.get(p.key) ?? { sum: 0, n: 0, sub: 0, hasSub: false }
      a.sum += p.avg; a.n += 1
      if (p.subIndex != null) { a.sub += p.subIndex; a.hasSub = true }
      acc.set(p.key, a)
    }
  }

  return {
    aqi: Math.min(500, Math.max(0, mean)),
    category: { label: cat.label, hex: cat.hex },
    dominantKey,
    dominant,
    station: `City average of ${perStation.length} CPCB monitor${perStation.length === 1 ? '' : 's'}`,
    stationKm: null,
    city,
    state,
    stationCount: perStation.length,
    updatedAt,
    fetchedAt: new Date().toISOString(),
    scale: 'CPCB NAQI (India) — capped at 500',
    pollutants: [...acc.entries()]
      .map(([key, a]) => ({
        key,
        name: CPCB_POLLUTANT_NAMES[key],
        avg: Math.round((a.sum / a.n) * 10) / 10,
        subIndex: a.hasSub ? Math.round(a.sub / a.n) : null,
      }))
      .sort((a, b) => (b.subIndex ?? 0) - (a.subIndex ?? 0)),
  }
}
