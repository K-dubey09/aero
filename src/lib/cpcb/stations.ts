/**
 * @module cpcb/stations
 * Station ↔ city mapping and geometry: our monitored-city ids → the feed's
 * city labels (feedCityName), nearest-monitor selection over coordinates
 * (pickNearestStation, haversine, 25 km representativeness cap), display
 * labels (prettyStationLabel) and beyondCpcbIndex — the raw-concentration
 * range check for readings past the last breakpoint. Pure.
 */

import type { PollutantKey } from '../aqi'

// ------------------------------------------------------------------ station ↔ city mapping

/**
 * Our monitored-city ids/names → the city labels CPCB uses in the feed.
 * e.g. every Delhi sub-city maps to feed city "Delhi" (CPCB runs ~40
 * CAAQMS monitors across NCT).
 */
export function feedCityName(cityId: string, cityName: string): string {
  const id = cityId.toLowerCase()
  if (id.startsWith('delhi')) return 'Delhi'
  // strip qualifiers like "Delhi (central)" → "Delhi"
  return cityName.replace(/\s*\(.*\)\s*/g, '').trim()
}

// ------------------------------------------------------------------ nearest station

export interface StationCoords { label: string; lat: number; lon: number }

/** Haversine distance in km — same math as ./aqi.ts. */
function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

/**
 * Picks the monitor nearest to the user's coordinates. Only stations with
 * resolved coordinates participate; beyond 25 km the station value stops
 * being representative of the user's airshed and callers fall back to the
 * city average.
 */
export function pickNearestStation(
  stations: StationCoords[],
  lat: number,
  lon: number,
  maxKm = 25,
): { label: string; km: number } | null {
  let best: { label: string; km: number } | null = null
  for (const s of stations) {
    const km = haversine(lat, lon, s.lat, s.lon)
    if (km <= maxKm && (best == null || km < best.km)) best = { label: s.label, km }
  }
  return best
}

/** Short display label for a monitor: "Indirapuram, Ghaziabad" */
export function prettyStationLabel(station: string, city: string): string {
  const head = station.split(/\s+-\s+/)[0]?.trim() || station
  return city && !head.toLowerCase().includes(city.toLowerCase()) ? `${head}, ${city}` : head
}

/** CPCB index range check — true when a raw concentration passes the last breakpoint. */
export function beyondCpcbIndex(pollutants: Partial<Record<PollutantKey, number>>): boolean {
  const caps: Partial<Record<PollutantKey, number>> = {
    pm25: 500, pm10: 800, no2: 1000, so2: 3200, co: 60, o3: 1500, nh3: 2400,
  }
  return (Object.keys(caps) as PollutantKey[]).some((k) => {
    const v = pollutants[k]
    const cap = caps[k]
    return v != null && cap != null && v > cap
  })
}
