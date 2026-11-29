import type { PollutantKey } from './aqi'
import type {
  HourlyPoint, WeatherNow, WhoRow, DispersionResult, ActivityWindow,
  WeeklyPattern, Anomaly, ContributionRow, ActivityKey,
} from './analytics'

export type { HourlyPoint, WeatherNow, WhoRow, DispersionResult, ActivityWindow, WeeklyPattern, Anomaly, ContributionRow, ActivityKey }
export type { PollutantKey }
export type { MemberProfile, MemberProfileInput } from './health'

export interface PollutantReading {
  key: PollutantKey
  name: string
  full: string
  unit: string
  value: number | null
  subIndex: number | null
  who: number | null
}

export interface CityMeta {
  id: string
  name: string
  region: string
  lat: number
  lon: number
  isCustom?: boolean
  nearestKm?: number | null
}

/** Where the headline number comes from — shown verbatim on the dashboard. */
export interface AirSourceInfo {
  kind: 'station' | 'model'
  label: string
  detail?: string | null
  observedAt?: string | null
  scale: string
  hourlySource?: string
  /** raw reading exceeded the official CPCB 0-500 range (index capped at 500) */
  beyondIndex?: boolean
  crossCheck?: string[]
}

export interface AirQualityData {
  city: CityMeta
  updatedAt: string
  localTime: string
  /** null = NO DATA (no valid readings) — the UI shows a grey No-Data state,
   *  never "Good": missing data is not clean air (v4.6 audit fix) */
  aqi: number | null
  /** reading completeness: ok | partial (some sub-indices missing) | stale (>90 min old) | no-data */
  dataStatus?: 'ok' | 'partial' | 'stale' | 'no-data'
  availablePollutants?: PollutantKey[]
  missingPollutants?: PollutantKey[]
  /** minutes since the underlying reading (station observation or model hour) */
  dataAgeMinutes?: number | null
  category: { label: string; hex: string; glow: string; summary: string }
  dominant: { key: PollutantKey; name: string; full: string } | null
  pollutants: PollutantReading[]
  weather: WeatherNow
  hourly: HourlyPoint[]
  nowIndex: number
  bestWindow: { start: string; end: string; aqi: number; pretty: string } | null
  daily: Array<{ date: string; label: string; aqi: number | null; max: number | null; category: string; hex: string; isPast: boolean }>
  trend: { direction: 'improving' | 'worsening' | 'stable'; deltaPct: number; pastMean: number | null; nextMean: number | null }
  source?: AirSourceInfo
  analysis: {
    who: WhoRow[]
    cigarettes: number | null
    dispersion: DispersionResult
    activities: ActivityWindow[]
    weekly: WeeklyPattern
    anomalies: Anomaly[]
    contributions: ContributionRow[]
  }
}

export interface CompareRow {
  id: string; name: string; region: string; lat: number; lon: number
  /** null = no valid readings for this city (rendered as No Data, sorted last) */
  aqi: number | null; category: { label: string; hex: string }
  dominant: string | null; pm25: number | null; pm10: number | null
  /** 'cpcb-ground' when an official monitor value exists for this city */
  aqiSource?: 'cpcb-ground' | 'model'
  /** the CAMS model-grid value alone (shown for transparency) */
  modelAqi?: number | null
}

export type LocationSel =
  | { kind: 'city'; id: string; name: string; region: string }
  | { kind: 'custom'; lat: number; lon: number; name: string; region: string }

export function locationParams(loc: LocationSel): string {
  if (loc.kind === 'city') return `city=${encodeURIComponent(loc.id)}`
  const p = new URLSearchParams({
    lat: String(loc.lat),
    lon: String(loc.lon),
    name: loc.name,
    region: loc.region,
  })
  return p.toString()
}

export function locationKey(loc: LocationSel): string {
  return loc.kind === 'city' ? `city:${loc.id}` : `pin:${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}`
}

export function locationLabel(loc: LocationSel): string {
  return loc.region ? `${loc.name} · ${loc.region}` : loc.name
}
