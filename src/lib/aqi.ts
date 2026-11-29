/**
 * CPCB (Central Pollution Control Board, India) AQI engine.
 *
 * Implements the official National Air Quality Index (NAQI) methodology:
 * a sub-index per pollutant via linear interpolation of the official
 * breakpoint table, overall AQI = max of available sub-indices.
 *
 * This module is alias-free on purpose: it is imported both by the Next.js
 * app (via @/lib/aqi) and by the air-data mini-service (relative path).
 */

export type PollutantKey = 'pm25' | 'pm10' | 'no2' | 'so2' | 'co' | 'o3' | 'nh3'

// [cLow, cHigh, iLow, iHigh]
// PM2.5, PM10, NO2, SO2, NH3: 24h averages. CO (mg/m3), O3: 8h averages.
// Open-Meteo returns instantaneous hourly values; live dashboards apply the
// same breakpoints to hourly values — we follow that convention.
const BREAKPOINTS: Record<PollutantKey, number[][]> = {
  pm25: [
    [0, 30, 0, 50], [30, 60, 50, 100], [60, 90, 100, 200],
    [90, 120, 200, 300], [120, 250, 300, 400], [250, 500, 400, 500],
  ],
  pm10: [
    [0, 50, 0, 50], [50, 100, 50, 100], [100, 250, 100, 200],
    [250, 350, 200, 300], [350, 430, 300, 400], [430, 800, 400, 500],
  ],
  no2: [
    [0, 40, 0, 50], [40, 80, 50, 100], [80, 180, 100, 200],
    [180, 280, 200, 300], [280, 400, 300, 400], [400, 1000, 400, 500],
  ],
  so2: [
    [0, 40, 0, 50], [40, 80, 50, 100], [80, 380, 100, 200],
    [380, 800, 200, 300], [800, 1600, 300, 400], [1600, 3200, 400, 500],
  ],
  co: [
    [0, 1.0, 0, 50], [1.0, 2.0, 50, 100], [2.0, 10, 100, 200],
    [10, 17, 200, 300], [17, 34, 300, 400], [34, 60, 400, 500],
  ],
  o3: [
    [0, 50, 0, 50], [50, 100, 50, 100], [100, 168, 100, 200],
    [168, 208, 200, 300], [208, 748, 300, 400], [748, 1500, 400, 500],
  ],
  nh3: [
    [0, 100, 0, 50], [100, 200, 50, 100], [200, 400, 100, 200],
    [400, 800, 200, 300], [800, 1200, 300, 400], [1200, 2400, 400, 500],
  ],
}

export function subIndex(key: PollutantKey, c: number | null | undefined): number | null {
  if (c == null || !Number.isFinite(c) || c < 0) return null
  const bps = BREAKPOINTS[key]
  if (c === 0) return 0
  for (const [cLo, cHi, iLo, iHi] of bps) {
    if (c >= cLo && c <= cHi) {
      return Math.round(iLo + ((iHi - iLo) * (c - cLo)) / (cHi - cLo))
    }
  }
  return c > bps[bps.length - 1][1] ? 500 : null
}

export interface AqiResult {
  /** null = NO DATA: the reading set was empty/all-null. Missing data is NOT
   *  clean air and must never render as "Good" — callers treat null as an
   *  explicit no-data state (grey chip, no alerts, agent says unavailable). */
  aqi: number | null
  dominant: PollutantKey | null
  subIndices: Partial<Record<PollutantKey, number>>
}

export function computeAqi(readings: Partial<Record<PollutantKey, number | null>>): AqiResult {
  const subIndices: Partial<Record<PollutantKey, number>> = {}
  let aqi: number | null = null
  let dominant: PollutantKey | null = null
  for (const key of Object.keys(BREAKPOINTS) as PollutantKey[]) {
    const si = subIndex(key, readings[key])
    if (si != null) {
      subIndices[key] = si
      if (aqi == null || si > aqi) {
        aqi = si
        dominant = key
      }
    }
  }
  return { aqi, dominant, subIndices }
}

// ---------------------------------------------------------------- CPCB averaging windows

/**
 * Official NAQI is computed on AVERAGED concentrations, not instantaneous
 * ones (CPCB NAQI methodology):
 *   - PM2.5, PM10, NO2, SO2, NH3 → 24-hour average (needs ≥16 hours of data)
 *   - CO, O3                     → 8-hour running average (needs ≥6 hours)
 *
 * Points covered by a CPCB monitor get the monitor's own ground values; every
 * other point falls back to the atmospheric model, and THIS function is what
 * makes that fallback track the official index instead of swinging with each
 * hour's raw reading. Reports how many valid hours each window used so the
 * caller can fall back to the instantaneous reading when the minimum-data
 * rule is not met (standard live-dashboard behaviour).
 */

export interface SeriesPoint {
  time: string
  readings: Partial<Record<PollutantKey, number | null>>
}

export interface WindowedResult {
  /** averaged concentration per pollutant (only where ≥1 valid hour exists) */
  readings: Partial<Record<PollutantKey, number>>
  /** valid hours actually used per pollutant window */
  coverage: Partial<Record<PollutantKey, number>>
  /** true when every reported window met the CPCB minimum-data rule */
  sufficient: boolean
}

const WINDOW_24H_KEYS: PollutantKey[] = ['pm25', 'pm10', 'no2', 'so2', 'nh3']
const WINDOW_8H_KEYS: PollutantKey[] = ['co', 'o3']
export const CPCB_MIN_24H = 16
export const CPCB_MIN_8H = 6

function averageWindow(
  series: SeriesPoint[],
  endIndex: number,
  hours: number,
  key: PollutantKey,
): { value: number | null; coverage: number } {
  let sum = 0
  let n = 0
  for (let i = Math.max(0, endIndex - hours + 1); i <= endIndex; i++) {
    const v = series[i]?.readings?.[key]
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      sum += v
      n++
    }
  }
  return { value: n ? sum / n : null, coverage: n }
}

export function cpcbWindowed(series: SeriesPoint[], endIndex: number): WindowedResult {
  const readings: Partial<Record<PollutantKey, number>> = {}
  const coverage: Partial<Record<PollutantKey, number>> = {}
  let sufficient = true
  for (const key of WINDOW_24H_KEYS) {
    const { value, coverage: n } = averageWindow(series, endIndex, 24, key)
    if (value != null) readings[key] = value
    coverage[key] = n
    if (value != null && n < CPCB_MIN_24H) sufficient = false
  }
  for (const key of WINDOW_8H_KEYS) {
    const { value, coverage: n } = averageWindow(series, endIndex, 8, key)
    if (value != null) readings[key] = value
    coverage[key] = n
    if (value != null && n < CPCB_MIN_8H) sufficient = false
  }
  return { readings, coverage, sufficient }
}

// ---------------------------------------------------------------- categories

export interface AqiCategory {
  label: string
  min: number
  max: number
  hex: string        // category color (CPCB-style palette)
  glow: string       // rgba glow for the mission-control gauge
  summary: string    // generic health summary
}

export const CATEGORIES: AqiCategory[] = [
  { label: 'Good',        min: 0,   max: 50,  hex: '#22c55e', glow: '34,197,94',   summary: 'Air is clean. Perfect day to be outdoors.' },
  { label: 'Satisfactory', min: 51, max: 100, hex: '#a3e635', glow: '163,230,53',  summary: 'Minor discomfort possible for a very sensitive few.' },
  { label: 'Moderate',    min: 101, max: 200, hex: '#facc15', glow: '250,204,21',  summary: 'Breathing discomfort for people with lung or heart disease, children and older adults.' },
  { label: 'Poor',        min: 201, max: 300, hex: '#fb923c', glow: '251,146,60',  summary: 'Breathing discomfort for most people on prolonged exposure. Trim outdoor time.' },
  { label: 'Very Poor',   min: 301, max: 400, hex: '#ef4444', glow: '239,68,68',   summary: 'Respiratory illness risk on prolonged exposure. Avoid outdoor exertion.' },
  { label: 'Severe',      min: 401, max: 500, hex: '#b91c1c', glow: '185,28,28',   summary: 'Affects healthy people — serious impact for those with existing conditions. Stay indoors.' },
]

export function categoryFor(aqi: number): AqiCategory {
  if (aqi <= 50) return CATEGORIES[0]
  if (aqi <= 100) return CATEGORIES[1]
  if (aqi <= 200) return CATEGORIES[2]
  if (aqi <= 300) return CATEGORIES[3]
  if (aqi <= 400) return CATEGORIES[4]
  return CATEGORIES[5]
}

/** Explicit NO-DATA state — grey, unmistakably not "Good": a missing or stale
 *  reading set must never be rendered (or alerted on) as clean air. */
export const NO_DATA_CATEGORY: AqiCategory = {
  label: 'No Data',
  min: -1,
  max: -1,
  hex: '#9ca3af',
  glow: '156,163,175',
  summary: 'No pollutant readings are available for this place right now — the index is unknown, not clean.',
}

/** Category for a possibly-null AQI — the one UI-safe entry point. */
export function categoryForNullable(aqi: number | null): AqiCategory {
  return aqi == null ? NO_DATA_CATEGORY : categoryFor(aqi)
}

/**
 * Competition rank of a reading inside a snapshot: 1 + number of rows with a
 * strictly higher AQI (ties share the better rank — same convention as CPCB
 * bulletin tables).
 *
 * THE one ranking rule for "your location vs network": server snapshot and
 * client fallback both call this, and rows without a valid AQI never outrank
 * a real value. A null reading itself has no rank. Ranking by VALUE — never by
 * matching an id inside the list — is what makes "#30 of 67 at AQI 314 while
 * #1 reads 288" impossible.
 */
export function rankFor(aqi: number | null | undefined, rows: Array<{ aqi: number | null | undefined }>): number | null {
  if (aqi == null || !Number.isFinite(aqi)) return null
  let rank = 1
  for (const r of rows) {
    if (r.aqi != null && Number.isFinite(r.aqi) && (r.aqi as number) > (aqi as number)) rank += 1
  }
  return rank
}

/**
 * "HH:MM" IST for an observation timestamp — handles BOTH timestamp shapes
 * the backend emits:
 *  - ISO instants ("2026-11-29T10:30:00Z", official CPCB feed) → converted
 *    to IST with the Asia/Kolkata timezone (a blind slice would show UTC).
 *  - local wall-clock hours ("2026-11-29T16:00", Open-Meteo timezone:auto
 *    model data — already IST) → sliced directly.
 * Returns null for null/invalid input so callers can fall back to their own
 * "updated N min ago" wording instead of printing "NaN:NaN".
 */
export function istClock(iso: string | null | undefined): string | null {
  if (!iso) return null
  if (iso.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(iso)) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return null
    return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
  }
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso) ? iso.slice(11, 16) : null
}

/** WCAG-safe TEXT color on a category-hex background: black on light colors
 *  (lime/yellow/orange tints), white on dark ones. Pure + tested. */
export function textOnCategory(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex ?? '').trim())
  if (!m) return '#ffffff'
  const n = parseInt(m[1], 16)
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luminance > 0.4 ? '#1c1917' : '#ffffff'
}

// ---------------------------------------------------------------- pollutants meta

export const POLLUTANT_META: Record<PollutantKey, { name: string; full: string; unit: string; who: number; whoNote: string }> = {
  pm25: { name: 'PM2.5', full: 'Fine particles (PM2.5)', unit: 'µg/m³', who: 15,  whoNote: 'WHO 2021 daily guideline' },
  pm10: { name: 'PM10',  full: 'Coarse particles (PM10)', unit: 'µg/m³', who: 45,  whoNote: 'WHO 2021 daily guideline' },
  no2:  { name: 'NO₂',   full: 'Nitrogen dioxide (NO₂)', unit: 'µg/m³', who: 25,  whoNote: 'WHO 2021 daily guideline' },
  so2:  { name: 'SO₂',   full: 'Sulphur dioxide (SO₂)',  unit: 'µg/m³', who: 40,  whoNote: 'WHO 2021 24-hour guideline' },
  co:   { name: 'CO',    full: 'Carbon monoxide (CO)',   unit: 'mg/m³', who: 4,   whoNote: 'WHO 2021 24-hour guideline (mg/m³)' },
  o3:   { name: 'O₃',    full: 'Ozone (O₃)',             unit: 'µg/m³', who: 100, whoNote: 'WHO 2021 8-hour guideline' },
  nh3:  { name: 'NH₃',   full: 'Ammonia (NH₃)',          unit: 'µg/m³', who: 0,   whoNote: 'No WHO guideline' },
}

// ---------------------------------------------------------------- cities

export interface CityDef { id: string; name: string; lat: number; lon: number; region: string }

export const CITIES: CityDef[] = [
  { id: 'delhi',          name: 'Delhi (central)', lat: 28.6139, lon: 77.2090, region: 'Delhi NCT' },
  { id: 'delhi-north',    name: 'North Delhi',     lat: 28.7100, lon: 77.2100, region: 'Delhi NCT' },
  { id: 'delhi-south',    name: 'South Delhi',     lat: 28.5245, lon: 77.2066, region: 'Delhi NCT' },
  { id: 'delhi-east',     name: 'East Delhi',      lat: 28.6310, lon: 77.2900, region: 'Delhi NCT' },
  { id: 'delhi-west',     name: 'West Delhi',      lat: 28.6470, lon: 77.1300, region: 'Delhi NCT' },
  { id: 'delhi-rohini',   name: 'Rohini',          lat: 28.7495, lon: 77.0565, region: 'Delhi NCT' },
  { id: 'delhi-dwarka',   name: 'Dwarka',          lat: 28.5921, lon: 77.0460, region: 'Delhi NCT' },
  { id: 'delhi-narela',   name: 'Narela',          lat: 28.8526, lon: 77.0929, region: 'Delhi NCT' },
  { id: 'delhi-shahdara', name: 'Shahdara',        lat: 28.6735, lon: 77.3100, region: 'Delhi NCT' },
  { id: 'ghaziabad',      name: 'Ghaziabad',       lat: 28.6692, lon: 77.4538, region: 'Uttar Pradesh' },
  { id: 'noida',          name: 'Noida',           lat: 28.5355, lon: 77.3910, region: 'Uttar Pradesh' },
  { id: 'greater-noida',  name: 'Greater Noida',   lat: 28.4744, lon: 77.5040, region: 'Uttar Pradesh' },
  { id: 'loni',           name: 'Loni',            lat: 28.7335, lon: 77.2865, region: 'Uttar Pradesh' },
  { id: 'hapur',          name: 'Hapur',           lat: 28.7306, lon: 77.7758, region: 'Uttar Pradesh' },
  { id: 'bulandshahr',    name: 'Bulandshahr',     lat: 28.4076, lon: 77.8497, region: 'Uttar Pradesh' },
  { id: 'gurugram',       name: 'Gurugram',        lat: 28.4595, lon: 77.0266, region: 'Haryana' },
  { id: 'faridabad',      name: 'Faridabad',       lat: 28.4089, lon: 77.3178, region: 'Haryana' },
  { id: 'bahadurgarh',    name: 'Bahadurgarh',     lat: 28.6929, lon: 76.9412, region: 'Haryana' },
  { id: 'sonipat',        name: 'Sonipat',         lat: 28.9931, lon: 77.0172, region: 'Haryana' },
  { id: 'rohtak',         name: 'Rohtak',          lat: 28.8955, lon: 76.6066, region: 'Haryana' },
  { id: 'panipat',        name: 'Panipat',         lat: 29.3909, lon: 76.9635, region: 'Haryana' },
  { id: 'karnal',         name: 'Karnal',          lat: 29.6857, lon: 76.9905, region: 'Haryana' },
  { id: 'bhiwadi',        name: 'Bhiwadi',         lat: 28.2103, lon: 76.8606, region: 'Rajasthan' },
  { id: 'alwar',          name: 'Alwar',           lat: 27.5526, lon: 76.6349, region: 'Rajasthan' },
  { id: 'meerut',         name: 'Meerut',          lat: 28.9845, lon: 77.7064, region: 'Uttar Pradesh' },
  { id: 'agra',           name: 'Agra',            lat: 27.1767, lon: 78.0081, region: 'Uttar Pradesh' },
  { id: 'lucknow',        name: 'Lucknow',         lat: 26.8467, lon: 80.9462, region: 'Uttar Pradesh' },
  { id: 'kanpur',         name: 'Kanpur',          lat: 26.4499, lon: 80.3319, region: 'Uttar Pradesh' },
  { id: 'varanasi',       name: 'Varanasi',        lat: 25.3176, lon: 82.9739, region: 'Uttar Pradesh' },
  { id: 'patna',          name: 'Patna',           lat: 25.5941, lon: 85.1376, region: 'Bihar' },
  { id: 'muzaffarpur',    name: 'Muzaffarpur',     lat: 26.1209, lon: 85.3647, region: 'Bihar' },
  { id: 'jaipur',         name: 'Jaipur',          lat: 26.9124, lon: 75.7873, region: 'Rajasthan' },
  { id: 'chandigarh',     name: 'Chandigarh',      lat: 30.7333, lon: 76.7794, region: 'Chandigarh' },
  { id: 'amritsar',       name: 'Amritsar',        lat: 31.6340, lon: 74.8723, region: 'Punjab' },
  { id: 'ludhiana',       name: 'Ludhiana',        lat: 30.9010, lon: 75.8573, region: 'Punjab' },
  { id: 'shimla',         name: 'Shimla',          lat: 31.1048, lon: 77.1734, region: 'Himachal Pradesh' },
  { id: 'dehradun',       name: 'Dehradun',        lat: 30.3165, lon: 78.0322, region: 'Uttarakhand' },
  { id: 'srinagar',       name: 'Srinagar',        lat: 34.0837, lon: 74.7973, region: 'Jammu & Kashmir' },
  { id: 'guwahati',       name: 'Guwahati',        lat: 26.1445, lon: 91.7362, region: 'Assam' },
  { id: 'shillong',       name: 'Shillong',        lat: 25.5788, lon: 91.8933, region: 'Meghalaya' },
  { id: 'kolkata',        name: 'Kolkata',         lat: 22.5726, lon: 88.3639, region: 'West Bengal' },
  { id: 'howrah',         name: 'Howrah',          lat: 22.5958, lon: 88.2636, region: 'West Bengal' },
  { id: 'siliguri',       name: 'Siliguri',        lat: 26.7271, lon: 88.3953, region: 'West Bengal' },
  { id: 'jamshedpur',     name: 'Jamshedpur',      lat: 22.8046, lon: 86.2029, region: 'Jharkhand' },
  { id: 'ranchi',         name: 'Ranchi',          lat: 23.3441, lon: 85.3096, region: 'Jharkhand' },
  { id: 'raipur',         name: 'Raipur',          lat: 21.2514, lon: 81.6296, region: 'Chhattisgarh' },
  { id: 'bhopal',         name: 'Bhopal',          lat: 23.2599, lon: 77.4126, region: 'Madhya Pradesh' },
  { id: 'indore',         name: 'Indore',          lat: 22.7196, lon: 75.8577, region: 'Madhya Pradesh' },
  { id: 'gwalior',        name: 'Gwalior',         lat: 26.2183, lon: 78.1828, region: 'Madhya Pradesh' },
  { id: 'ahmedabad',      name: 'Ahmedabad',       lat: 23.0225, lon: 72.5714, region: 'Gujarat' },
  { id: 'surat',          name: 'Surat',           lat: 21.1702, lon: 72.8311, region: 'Gujarat' },
  { id: 'mumbai',         name: 'Mumbai',          lat: 19.0760, lon: 72.8777, region: 'Maharashtra' },
  { id: 'pune',           name: 'Pune',            lat: 18.5204, lon: 73.8567, region: 'Maharashtra' },
  { id: 'nagpur',         name: 'Nagpur',          lat: 21.1458, lon: 79.0882, region: 'Maharashtra' },
  { id: 'nashik',         name: 'Nashik',          lat: 19.9975, lon: 73.7898, region: 'Maharashtra' },
  { id: 'hyderabad',      name: 'Hyderabad',       lat: 17.3850, lon: 78.4867, region: 'Telangana' },
  { id: 'vijayawada',     name: 'Vijayawada',      lat: 16.5062, lon: 80.6480, region: 'Andhra Pradesh' },
  { id: 'visakhapatnam',  name: 'Visakhapatnam',   lat: 17.6868, lon: 83.2185, region: 'Andhra Pradesh' },
  { id: 'bengaluru',      name: 'Bengaluru',       lat: 12.9716, lon: 77.5946, region: 'Karnataka' },
  { id: 'mysuru',         name: 'Mysuru',          lat: 12.2958, lon: 76.6394, region: 'Karnataka' },
  { id: 'chennai',        name: 'Chennai',         lat: 13.0827, lon: 80.2707, region: 'Tamil Nadu' },
  { id: 'coimbatore',     name: 'Coimbatore',      lat: 11.0168, lon: 76.9558, region: 'Tamil Nadu' },
  { id: 'madurai',        name: 'Madurai',         lat: 9.9252,  lon: 78.1198, region: 'Tamil Nadu' },
  { id: 'kochi',          name: 'Kochi',           lat: 9.9312,  lon: 76.2673, region: 'Kerala' },
  { id: 'thiruvananthapuram', name: 'Thiruvananthapuram', lat: 8.5241, lon: 76.9366, region: 'Kerala' },
  { id: 'bhubaneswar',    name: 'Bhubaneswar',     lat: 20.2961, lon: 85.8245, region: 'Odisha' },
  { id: 'jammu',          name: 'Jammu',           lat: 32.7266, lon: 74.8570, region: 'Jammu & Kashmir' },
]

export function findCity(id: string): CityDef | undefined {
  return CITIES.find((c) => c.id === id)
}

/** Great-circle distance in km (haversine). */
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

export function nearestCity(lat: number, lon: number): { city: CityDef; km: number } {
  let best = CITIES[0]
  let bestKm = distanceKm(lat, lon, best.lat, best.lon)
  for (const c of CITIES.slice(1)) {
    const km = distanceKm(lat, lon, c.lat, c.lon)
    if (km < bestKm) { best = c; bestKm = km }
  }
  return { city: best, km: bestKm }
}

// ---------------------------------------------------------------- formatting helpers

export function fmtValue(v: number | null, key: PollutantKey): string {
  if (v == null) return '–'
  return key === 'co' ? v.toFixed(1) : String(Math.round(v))
}
