/**
 * AeroGuard analytics engine — the "better analysis" layer.
 *
 * Pure, dependency-free functions that turn raw air-quality + weather data
 * into insights: WHO exceedance, cigarette equivalence, atmospheric
 * dispersion scoring, activity planning, weekly patterns, anomalies and an
 * indoor-air estimator. Shared by API routes and (re-exported) UI.
 */
import { computeAqi, categoryFor, POLLUTANT_META, type PollutantKey } from './aqi'

// ---------------------------------------------------------------- shared shapes

export interface HourlyPoint {
  time: string        // local ISO "YYYY-MM-DDTHH:mm"
  /** null = that hour had no valid readings — a gap, never "Good" */
  aqi: number | null
  pm25: number | null
  pm10: number | null
  no2: number | null
  o3: number | null
  so2: number | null
  co: number | null
  nh3: number | null
}

export interface DailyPoint {
  date: string
  label: string
  /** null = no valid readings that day — shown as No Data */
  aqi: number | null
  category: string
  hex: string
}

export interface WeatherNow {
  temperature: number | null
  humidity: number | null
  windSpeed: number | null
  windDirection: number | null
  precipitation: number | null
  weatherCode: number | null
  sunrise: string | null
  sunset: string | null
}

// ---------------------------------------------------------------- WHO exceedance

export interface WhoRow {
  key: PollutantKey
  name: string
  unit: string
  value: number | null
  who: number
  ratio: number | null // value / who, null when no guideline
}

export function whoExceedance(readings: Partial<Record<PollutantKey, number | null>>): WhoRow[] {
  return (Object.keys(POLLUTANT_META) as PollutantKey[])
    .filter((k) => POLLUTANT_META[k].who > 0)
    .map((k) => {
      const meta = POLLUTANT_META[k]
      const value = readings[k] ?? null
      return {
        key: k,
        name: meta.name,
        unit: meta.unit,
        value,
        who: meta.who,
        ratio: value != null && meta.who > 0 ? value / meta.who : null,
      }
    })
}

// ---------------------------------------------------------------- cigarette equivalence
// Berkeley Earth method: sustained exposure to 22 µg/m³ PM2.5 ≈ 1 cigarette/day.

export function cigarettesPerDay(pm25: number | null): number | null {
  if (pm25 == null) return null
  const c = pm25 / 22
  return c < 0.05 ? 0 : Math.round(c * 10) / 10
}

// ---------------------------------------------------------------- dispersion

export interface DispersionResult {
  score: number          // 0-100, higher = better dispersal
  label: 'Poor' | 'Weak' | 'Fair' | 'Good'
  note: string
  stagnant: boolean
}

export function dispersionScore(w: WeatherNow): DispersionResult {
  const wind = w.windSpeed ?? 0
  const humidity = w.humidity ?? 0
  const rain = w.precipitation ?? 0

  let score = 20
  if (wind >= 1.5) score += 20
  if (wind >= 4) score += 25
  if (wind >= 8) score += 25
  if (rain >= 0.5) score += 15
  else if (rain > 0.1) score += 8
  if (humidity > 90 && wind < 4) score -= 10
  score = Math.max(5, Math.min(100, score))

  const stagnant = wind < 1.5 && rain < 0.2
  const label: DispersionResult['label'] =
    score >= 75 ? 'Good' : score >= 50 ? 'Fair' : score >= 30 ? 'Weak' : 'Poor'

  const notes: string[] = []
  if (wind < 1.5) notes.push('nearly calm winds')
  else if (wind < 4) notes.push(`light winds (~${wind.toFixed(1)} km/h)`)
  else notes.push(`winds ~${wind.toFixed(1)} km/h helping clear pollutants`)
  if (humidity > 85) notes.push('very humid air holds haze near the ground')
  if (rain >= 0.5) notes.push('rain is scrubbing the air right now')
  if (stagnant) notes.push('pollutants will build up locally')

  return {
    score,
    label,
    stagnant,
    note: `${label} dispersal: ${notes.join(', ')}.`,
  }
}

// ---------------------------------------------------------------- activity planner

export type ActivityKey = 'run' | 'walk' | 'cycle' | 'kids' | 'sport' | 'senior'

export const ACTIVITY_META: Record<ActivityKey, { label: string; icon: string; maxGood: number; maxOk: number }> = {
  run:    { label: 'Outdoor run',        icon: 'run',    maxGood: 100, maxOk: 153 },
  walk:   { label: 'Brisk walk',         icon: 'walk',   maxGood: 120, maxOk: 180 },
  cycle:  { label: 'Cycling / commute',  icon: 'cycle',  maxGood: 120, maxOk: 180 },
  kids:   { label: 'Kids outdoor play',  icon: 'kids',   maxGood: 100, maxOk: 140 },
  sport:  { label: 'Team sport / gym outside', icon: 'sport', maxGood: 100, maxOk: 150 },
  senior: { label: 'Seniors morning walk', icon: 'senior', maxGood: 100, maxOk: 150 },
}

export interface ActivityWindow {
  key: ActivityKey
  verdict: 'good' | 'ok' | 'avoid'
  verdictLabel: string
  bestStart: string | null  // "HH:mm"
  bestEnd: string | null
  bestAqi: number | null
  bestDay: string | null    // weekday short
}

const DAYLIGHT_PENALTY = (hour: number) => (hour >= 6 && hour <= 20 ? 0 : 25)

export function planActivities(hourly: HourlyPoint[], nowIdx: number): ActivityWindow[] {
  const keys = Object.keys(ACTIVITY_META) as ActivityKey[]
  const horizon = hourly.slice(nowIdx + 1, nowIdx + 37) // next 36 h
  const currentAqi = hourly[nowIdx]?.aqi ?? null

  return keys.map((key) => {
    const { maxGood, maxOk } = ACTIVITY_META[key]
    const nowVerdict: ActivityWindow['verdict'] =
      currentAqi == null ? 'avoid' : currentAqi <= maxGood ? 'good' : currentAqi <= maxOk ? 'ok' : 'avoid'

    let bestIdx = -1
    let bestScore = Infinity
    horizon.forEach((h, i) => {
      if (h.aqi == null) return // no-reading hours are never "the best window"
      const hour = Number(h.time.slice(11, 13))
      const score = h.aqi + DAYLIGHT_PENALTY(hour)
      if (score < bestScore) { bestScore = score; bestIdx = i }
    })

    let bestStart: string | null = null
    let bestEnd: string | null = null
    let bestAqi: number | null = null
    let bestDay: string | null = null
    if (bestIdx >= 0 && horizon[bestIdx].aqi != null) {
      bestStart = horizon[bestIdx].time.slice(11, 16)
      bestEnd = horizon[Math.min(bestIdx + 1, horizon.length - 1)].time.slice(11, 16)
      bestAqi = Math.round(horizon[bestIdx].aqi as number)
      bestDay = new Date(horizon[bestIdx].time + ':00').toLocaleDateString('en-IN', { weekday: 'short' })
    }

    return {
      key,
      verdict: nowVerdict,
      verdictLabel: nowVerdict === 'good' ? 'Go now' : nowVerdict === 'ok' ? 'Caution' : 'Avoid now',
      bestStart,
      bestEnd,
      bestAqi,
      bestDay,
    }
  })
}

// ---------------------------------------------------------------- weekly pattern

export interface WeeklyPattern {
  morningPeak: number | null    // avg AQI 06-10
  eveningPeak: number | null    // avg AQI 18-23
  nightAvg: number | null       // 00-05
  afternoonAvg: number | null   // 12-16
  typicalDay: Array<{ hour: number; aqi: number }>  // avg AQI per hour-of-day over past week
  bestHour: { hour: number; aqi: number } | null
  worstHour: { hour: number; aqi: number } | null
  bestDay: { label: string; aqi: number } | null
  worstDay: { label: string; aqi: number } | null
  peakNote: string
}

function sliceAvg(list: number[]): number | null {
  if (!list.length) return null
  return Math.round(list.reduce((s, v) => s + v, 0) / list.length)
}

export function weeklyPattern(hourly: HourlyPoint[], nowIdx: number): WeeklyPattern {
  const past = hourly.slice(Math.max(0, nowIdx - 168), nowIdx + 1) // up to 7 days back

  const vals = (pred: (hour: number) => boolean) => past.filter((h) => h.aqi != null && pred(Number(h.time.slice(11, 13)))).map((h) => h.aqi as number)
  const morningPeak = sliceAvg(vals((x) => x >= 6 && x <= 10))
  const eveningPeak = sliceAvg(vals((x) => x >= 18 && x <= 23))
  const nightAvg = sliceAvg(vals((x) => x <= 5))
  const afternoonAvg = sliceAvg(vals((x) => x >= 12 && x <= 16))

  const byHour: number[][] = Array.from({ length: 24 }, () => [])
  for (const h of past) if (h.aqi != null) byHour[Number(h.time.slice(11, 13))]?.push(h.aqi)
  const typicalDay = byHour.map((arr, hour) => ({ hour, aqi: arr.length ? Math.round(arr.reduce((s, v) => s + v, 0) / arr.length) : 0 }))

  const bestHour = [...typicalDay].sort((a, b) => a.aqi - b.aqi)[0] ?? null
  const worstHour = [...typicalDay].sort((a, b) => b.aqi - a.aqi)[0] ?? null

  const byDay = new Map<string, number[]>()
  for (const h of past) {
    if (h.aqi == null) continue
    const label = new Date(h.time + ':00').toLocaleDateString('en-IN', { weekday: 'short' })
    const arr = byDay.get(label) ?? []
    arr.push(h.aqi)
    byDay.set(label, arr)
  }
  const dayMeans = Array.from(byDay.entries()).map(([label, arr]) => ({ label, aqi: Math.round(arr.reduce((s, v) => s + v, 0) / arr.length) }))
  const bestDay = [...dayMeans].sort((a, b) => a.aqi - b.aqi)[0] ?? null
  const worstDay = [...dayMeans].sort((a, b) => b.aqi - a.aqi)[0] ?? null

  let peakNote = 'Air stays fairly even through the day.'
  if (morningPeak != null && eveningPeak != null) {
    if (morningPeak > eveningPeak * 1.15) peakNote = `Mornings (06–10h, ≈AQI ${morningPeak}) are the most polluted part of the day — evenings breathe easier.`
    else if (eveningPeak > morningPeak * 1.15) peakNote = `Evenings (18–23h, ≈AQI ${eveningPeak}) carry the daily smog peak — plan errands earlier.`
  }
  if (afternoonAvg != null && morningPeak != null && afternoonAvg < morningPeak * 0.75 && afternoonAvg > 0) {
    peakNote += ` Mid-afternoon (≈AQI ${afternoonAvg}) is consistently the cleanest stretch.`
  }

  return { morningPeak, eveningPeak, nightAvg, afternoonAvg, typicalDay, bestHour, worstHour, bestDay, worstDay, peakNote }
}

// ---------------------------------------------------------------- anomalies

export interface Anomaly {
  kind: 'max' | 'min' | 'spike'
  label: string
  time: string
  aqi: number
}

export function anomalies(hourly: HourlyPoint[], nowIdx: number): Anomaly[] {
  const past = hourly.slice(Math.max(0, nowIdx - 72), nowIdx + 1).filter((h) => h.aqi != null)
  if (past.length < 12) return []
  const out: Anomaly[] = []
  const mean = past.reduce((s, h) => s + (h.aqi as number), 0) / past.length

  const max = [...past].sort((a, b) => (b.aqi as number) - (a.aqi as number))[0]
  const min = [...past].sort((a, b) => (a.aqi as number) - (b.aqi as number))[0]
  out.push({
    kind: 'max',
    label: `Worst hour in the last 3 days: ${new Date(max.time + ':00').toLocaleString('en-IN', { weekday: 'short', hour: '2-digit', minute: '2-digit' })} at AQI ${max.aqi}`,
    time: max.time,
    aqi: max.aqi as number,
  })
  out.push({
    kind: 'min',
    label: `Cleanest hour in the last 3 days: ${new Date(min.time + ':00').toLocaleString('en-IN', { weekday: 'short', hour: '2-digit', minute: '2-digit' })} at AQI ${min.aqi}`,
    time: min.time,
    aqi: min.aqi as number,
  })
  const spikes = past.filter((h) => (h.aqi as number) > mean * 1.5 && (h.aqi as number) >= 150)
  if (spikes.length) {
    const s = spikes[spikes.length - 1]
    const spikeAqi = s.aqi as number
    out.push({
      kind: 'spike',
      label: `Pollution spike detected — AQI jumped to ${spikeAqi} around ${s.time.slice(11, 16)} (${Math.round((spikeAqi / mean - 1) * 100)}% above the 3-day mean).`,
      time: s.time,
      aqi: spikeAqi,
    })
  }
  return out
}

// ---------------------------------------------------------------- indoor estimator

export interface IndoorSettings { windowsClosed: boolean; purifier: boolean; exhaust: boolean }

export interface IndoorEstimate {
  pm25: number
  aqi: number
  category: { label: string; hex: string }
  reductionPct: number
  note: string
}

export function indoorEstimate(outdoorPm25: number | null, s: IndoorSettings): IndoorEstimate | null {
  if (outdoorPm25 == null) return null
  // Infiltration factor: sealed home keeps out ~45% of PM2.5, open windows ~15%.
  let factor = s.windowsClosed ? 0.55 : 0.85
  if (s.purifier) factor *= 0.4          // HEPA at ~4-5 ACH cuts steady-state heavily
  if (s.exhaust && !s.windowsClosed) factor = Math.min(1, factor + 0.08)
  const indoorPm25 = Math.max(2, Math.round(outdoorPm25 * factor))
  const { aqi } = computeAqi({ pm25: indoorPm25 })
  // a single-pollutant reading can never be "no data" (indoorPm25 >= 2) — keep the number contract
  const aqiNum = aqi ?? 0
  const cat = categoryFor(aqiNum)
  const reductionPct = Math.round((1 - indoorPm25 / Math.max(1, outdoorPm25)) * 100)
  const note = s.purifier && s.windowsClosed
    ? 'Sealed home + HEPA purifier gives the biggest drop.'
    : s.windowsClosed
      ? 'Windows shut — add a HEPA purifier for a much larger cut.'
      : 'Open windows let outdoor PM2.5 flow straight in — close them during peak smog hours.'
  return { pm25: indoorPm25, aqi: aqiNum, category: { label: cat.label, hex: cat.hex }, reductionPct, note }
}

// ---------------------------------------------------------------- pollutant contribution

export interface ContributionRow {
  key: PollutantKey
  name: string
  subIndex: number
  share: number // % of AQI attributable (share of max sub-index)
  hex: string
}

export function contribution(readings: Partial<Record<PollutantKey, number | null>>): ContributionRow[] {
  const { subIndices } = computeAqi(readings)
  // pair each present pollutant with its sub-index once, so the rest of the
  // function works on plain (key, value) tuples without non-null assertions
  const present: Array<[PollutantKey, number]> = (Object.keys(POLLUTANT_META) as PollutantKey[]).flatMap((k) => {
    const v = subIndices[k]
    return v != null ? [[k, v] as [PollutantKey, number]] : []
  })
  const total = present.reduce((s, [, v]) => s + v, 0) || 1
  return present
    .map(([k, v]) => ({
      key: k,
      name: POLLUTANT_META[k].name,
      subIndex: v,
      share: Math.round((v / total) * 100),
      hex: categoryFor(v).hex,
    }))
    .sort((a, b) => b.subIndex - a.subIndex)
    .slice(0, 6)
}
