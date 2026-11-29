/**
 * CPCB ground-monitor ingestion (station-first AQI).
 *
 * The satellite-assimilated CAMS model grid (Open-Meteo) systematically
 * under-estimates NCR winter smog — e.g. on 2026-11-27 09:30 IST it read
 * PM2.5 184 µg/m³ (CPCB AQI 349) at Crossing Republik while the real
 * monitor there measured ~3x that. That gap is the whole reason the
 * dashboard once said 360 while aqi.in said 572 and weather.com said 240.
 *
 * Fix: fetch the nearest real monitor from the official CPCB CAAQMS
 * publication and feed the RAW concentrations (µg/m³) through our own CPCB
 * breakpoint engine. The headline number then comes from a real sensor,
 * while the official CPCB 0-500 scale stays intact.
 *
 * Single ground-truth source (no third-party aggregator in the loop):
 *   data.gov.in CPCB CAAQMS feed (src/lib/cpcb-server.ts) — the official
 *   CPCB publication, keyless by default, monitor pinned by geocoded
 *   coordinates within 25 km, official city average beyond it.
 *
 * Without a monitor reading the app transparently falls back to the CAMS
 * model estimate, clearly labelled in the UI.
 */

import { categoryFor, type PollutantKey } from './aqi'
import { officialForCoords } from './cpcb-server'
import { beyondCpcbIndex, type OfficialAqi } from './cpcb'

/** CPCB index range check — true when a raw concentration passes the last breakpoint. */
export { beyondCpcbIndex } from './cpcb'

export interface StationReading {
  aqi: number // CPCB India AQI computed from raw concentrations
  category: { label: string; hex: string; glow: string; summary: string }
  dominant: { key: PollutantKey; name: string } | null
  pollutants: Partial<Record<PollutantKey, number>>
  subIndices: Partial<Record<PollutantKey, number>>
  /** CPCB index officially tops out at 500 — true when raw readings exceed the top breakpoints */
  beyondIndex: boolean
  stationName: string
  attribution: string
  observedAt: string | null
}

/**
 * Official CPCB snapshot → StationReading (the contract air-data-core merges).
 * Pure and testable.
 */
export function officialToReading(official: OfficialAqi): StationReading {
  const pollutants: Partial<Record<PollutantKey, number>> = {}
  const subIndices: Partial<Record<PollutantKey, number>> = {}
  for (const p of official.pollutants) {
    pollutants[p.key] = p.avg
    if (p.subIndex != null) subIndices[p.key] = p.subIndex
  }
  return {
    aqi: official.aqi,
    category: categoryFor(official.aqi),
    dominant: official.dominantKey ? { key: official.dominantKey, name: official.dominant ?? official.dominantKey.toUpperCase() } : null,
    pollutants,
    subIndices,
    beyondIndex: beyondCpcbIndex(pollutants),
    stationName: official.station,
    attribution: `CPCB CAAQMS · data.gov.in${official.stationKm != null ? ` · ${official.stationKm} km` : ''}`,
    observedAt: official.updatedAt,
  }
}

/**
 * Nearest-station CPCB reading from the official data.gov.in feed. Returns
 * null when no usable monitor reading exists — callers fall back to the
 * CPCB-indexed model estimate. Fail-soft by design: a feed outage must never
 * take the dashboard down.
 */
export async function fetchNearestStation(lat: number, lon: number): Promise<StationReading | null> {
  try {
    const official = await officialForCoords(lat, lon)
    if (official) return officialToReading(official)
  } catch {
    return null // fail-soft — the labelled model estimate keeps covering the point
  }
  return null
}
