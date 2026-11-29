/**
 * CPCB CAAQMS ground-truth ingestion — the official Indian AQI pipeline.
 *
 * Why this exists: the dashboard previously computed NAQI from Open-Meteo
 * (CAMS) model-grid concentrations. CAMS is a ~40 km forecast model that
 * systematically under-reads PM2.5 across the NCR winter basin (no street
 * level dust/stubble assimilation), so the app showed e.g. 360 while the
 * CPCB monitors the country actually follows reported far higher values.
 *
 * This module pulls the CPCB Continuous Ambient Air Quality Monitoring
 * Stations (CAAQMS) real-time feed published on data.gov.in
 * (resource 3b01bcb8-0bf7-4ab3-b796-6ba0bfcaa9a6 — "Real-time Air Quality
 * Index from various locations", maintained by CPCB) and computes the
 * National AQI exactly per the CPCB methodology:
 *
 *   - sub-index per pollutant via linear interpolation of the official
 *     breakpoint table (see ./aqi.ts — same table, unmodified)
 *   - 24 h averaging for PM2.5/PM10/NO2/SO2/NH3, 8 h for CO/O3 — which is
 *     precisely what the feed's pollutant_avg carries
 *   - overall AQI = max of available sub-indices, CAPPED AT 500
 *     (the Indian scale — unlike US EPA model feeds that Weather apps show)
 *
 * This file is dependency-free (no db, no node APIs) so unit tests and the
 * mini-service can use it directly. Server-side persistence lives in
 * ./cpcb-server.ts.
 */

import { computeAqi, categoryForNullable, type PollutantKey } from './aqi'

// ------------------------------------------------------------------ feed identity

/** Official data.gov.in resource id for CPCB real-time AQI. */
export const CPCB_RESOURCE_ID = '3b01bcb8-0bf7-4ab3-b796-6ba0bfcaa9a6'

/**
 * data.gov.in requires an api key. Registration is free (data.gov.in → API
 * key); until one is configured we fall back to the public sample key that
 * data.gov.in itself documents and publishes in its own API examples — it is
 * rate limited, which is fine because the feed is cached and pulled at most
 * once every CPCB_TTL_MS across the whole deployment.
 */
export const DATA_GOV_SAMPLE_KEY = '579b464db66ec23bdd000001cdd3946e44ce4aad7209ff7b23ac571b'

export function dataGovKey(): string {
  return process.env.DATA_GOV_IN_API_KEY?.trim() || DATA_GOV_SAMPLE_KEY
}

/** Base host overridable for tests (mock feed) and future mirrors. */
export function cpcbFeedBase(): string {
  return (process.env.CPCB_FEED_BASE ?? 'https://api.data.gov.in').replace(/\/+$/, '')
}

/** Feed cache window — CPCB CAAQMS updates roughly every 15-60 minutes. */
export const CPCB_TTL_MS = 15 * 60 * 1000

// ------------------------------------------------------------------ parsing

export interface CpcbRecord {
  state: string
  city: string
  station: string
  /** raw dd-mm-yyyy HH:MM (IST) straight from the feed */
  lastUpdateRaw: string
  pollutantId: string
  avg: number
  min: number | null
  max: number | null
}

export interface CpcbFeed {
  records: CpcbRecord[]
  /** true when records.length < reported total (paged/truncated feed) */
  truncated: boolean
  total: number | null
  fetchedAt: string
}

interface RawFeedRecord {
  state?: string
  city?: string
  station?: string
  last_update?: string
  pollutant_id?: string
  pollutant_min?: string | number
  pollutant_max?: string | number
  pollutant_avg?: string | number
}

function num(v: string | number | undefined): number | null {
  if (v == null) return null
  const n = typeof v === 'number' ? v : Number(String(v).trim())
  return Number.isFinite(n) ? n : null
}

/**
 * Combines successive pages of a paged feed query into one logical feed.
 *
 * Why paging: data.gov.in caps `limit` per request (the documented public
 * sample key returns at most ~10 records per call even when you ask for
 * 10000), so the whole-city snapshot must be assembled from successive
 * `offset` pages. Pages are concatenated in order; duplicate
 * station+pollutant rows (page-boundary overlap) are resolved to the newest
 * `last_update` so the accumulation is idempotent.
 */
export function accumulatePageRecords(pages: CpcbRecord[][], total: number | null): CpcbFeed {
  const seen = new Map<string, CpcbRecord>()
  const stamp = (r: CpcbRecord): number => {
    const iso = parseLastUpdateIst(r.lastUpdateRaw)
    return iso ? Date.parse(iso) : 0
  }
  for (const page of pages) {
    for (const r of page) {
      const id = `${r.station}\u0000${r.pollutantId}`
      const prev = seen.get(id)
      if (!prev || stamp(r) >= stamp(prev)) seen.set(id, r)
    }
  }
  const records = [...seen.values()]
  return {
    records,
    truncated: total != null ? records.length < total : false,
    total,
    fetchedAt: new Date().toISOString(),
  }
}

/** Tolerant parser — the feed occasionally ships empty strings / "NA". */
/** Structured schema-drift report for one feed payload — surfaced in logs
 *  (never a crash): an upstream field rename or shape change must be VISIBLE
 *  at the ingestion boundary instead of silently yielding zero records. */
export interface FeedDriftReport {
  /** field-level problems: [field, recordIndex or -1, detail] */
  issues: Array<{ field: string; record: number; detail: string }>
  /** true when the payload shape changed so much that NOTHING parsed */
  shapeChanged: boolean
}

export function validateFeedShape(json: unknown): FeedDriftReport {
  const issues: FeedDriftReport['issues'] = []
  const obj = (json ?? {}) as Record<string, unknown>
  if (!obj || typeof obj !== 'object' || Array.isArray(json)) {
    return { issues: [{ field: '$', record: -1, detail: 'payload is not an object — gateway error body or changed schema' }], shapeChanged: true }
  }
  if (!('records' in obj)) {
    return { issues: [{ field: 'records', record: -1, detail: 'records field missing entirely — upstream schema likely renamed' }], shapeChanged: true }
  }
  if (!Array.isArray(obj.records)) {
    return { issues: [{ field: 'records', record: -1, detail: `records is ${typeof obj.records}, expected array` }], shapeChanged: true }
  }
  const raw = obj.records as Array<Record<string, unknown>>
  raw.forEach((r, i) => {
    if (!r || typeof r !== 'object') {
      issues.push({ field: 'records[i]', record: i, detail: 'record is not an object' })
      return
    }
    if (r.pollutant_id == null || String(r.pollutant_id).trim() === '') {
      issues.push({ field: 'pollutant_id', record: i, detail: 'missing/empty' })
    }
    if (r.pollutant_avg == null || !Number.isFinite(Number(r.pollutant_avg))) {
      issues.push({ field: 'pollutant_avg', record: i, detail: `missing/non-numeric (${String(r.pollutant_avg)})` })
    }
    if (r.city == null || String(r.city).trim() === '') {
      issues.push({ field: 'city', record: i, detail: 'missing/empty' })
    }
  })
  const shapeChanged = raw.length > 0 && issues.length >= raw.length * 2 // every field of every record broken
  return { issues, shapeChanged }
}

/** WARN (once per parse) when the feed drifts — ingestion continues with the
 *  records that DID parse; drift must never become a silent zero-data day. */
export function reportFeedDrift(report: FeedDriftReport, context: string): void {
  if (!report.issues.length) return
  const sample = report.issues.slice(0, 4).map((x) => `${x.field}[${x.record}]: ${x.detail}`).join('; ')
  console.warn(
    `[cpcb] schema drift (${context}): ${report.issues.length} field issue(s), shapeChanged=${report.shapeChanged}. ` +
    `Sample — ${sample}. Ingestion continues with the records that parsed; investigate if this persists.`,
  )
}

export function parseCpcbFeed(json: unknown): CpcbFeed {
  const drift = validateFeedShape(json)
  reportFeedDrift(drift, 'parseCpcbFeed')
  const obj = (json ?? {}) as { records?: RawFeedRecord[]; total?: string | number }
  const raw = Array.isArray(obj.records) ? obj.records : []
  const records: CpcbRecord[] = []
  for (const r of raw) {
    const avg = num(r.pollutant_avg)
    const pid = (r.pollutant_id ?? '').trim()
    if (avg == null || !pid) continue
    records.push({
      state: (r.state ?? '').trim(),
      city: (r.city ?? '').trim(),
      station: (r.station ?? '').trim(),
      lastUpdateRaw: (r.last_update ?? '').trim(),
      pollutantId: pid,
      avg,
      min: num(r.pollutant_min),
      max: num(r.pollutant_max),
    })
  }
  const total = num(obj.total)
  return {
    records,
    truncated: total != null ? records.length < total : false,
    total,
    fetchedAt: new Date().toISOString(),
  }
}

// ------------------------------------------------------------------ pollutant mapping

/** data.gov.in pollutant_id → our PollutantKey. */
export function pollutantKeyFromId(id: string): PollutantKey | null {
  switch (id.trim().toUpperCase()) {
    case 'PM2.5': return 'pm25'
    case 'PM10': return 'pm10'
    case 'NO2': return 'no2'
    case 'SO2': return 'so2'
    case 'CO': return 'co'
    case 'OZONE': return 'o3'
    case 'NH3': return 'nh3'
    default: return null
  }
}

/**
 * Unit normalization at the ingestion boundary — EXPLICIT where the feed
 * declares a unit, documented heuristic where it does not.
 *
 * The data.gov.in CPCB feed reports CO in µg/m³ on some states and mg/m³ on
 * others, and its pollutant_unit field is usually "NA" (absent). CPCB NAQI
 * breakpoints for CO are in mg/m³, and real-world CAAQMS CO never exceeds
 * ~40 mg/m³ — so when no unit metadata exists, a value above 60 is
 * unambiguously µg/m³ and gets converted. That heuristic fires LOUDLY (a
 * schema/unit drift warning) so an upstream unit change is visible instead
 * of silently distorting the index.
 */
let coUnitHeuristicWarned = false
export function normalizeConcentration(key: PollutantKey, value: number, sourceUnit?: string | null): number {
  if (key === 'co') {
    const unit = (sourceUnit ?? '').trim().toLowerCase()
    if (unit === 'mg/m3' || unit === 'mg/m³') return value // explicitly mg — use as-is
    if (unit === 'ug/m3' || unit === 'µg/m3' || unit === 'μg/m3' || unit === 'µg/m³') return value / 1000
    // no unit metadata — magnitude heuristic (documented fallback)
    if (value > 60) {
      if (!coUnitHeuristicWarned) {
        coUnitHeuristicWarned = true
        console.warn(
          `[cpcb] unit drift guard: CO value ${value} exceeds the mg/m³ breakpoint range with no ` +
          'declared pollutant_unit — assumed µg/m³ and converted. If the feed changes units, update this boundary.',
        )
      }
      return value / 1000
    }
  }
  return value
}

/** "27-11-2026 09:00" (IST) → ISO instant, or null when unparsable. */
export function parseLastUpdateIst(raw: string): string | null {
  const m = raw.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const [, d, mo, y, h, mi] = m
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${h.padStart(2, '0')}:${mi}:00+05:30`
  const t = new Date(iso)
  return Number.isFinite(t.getTime()) ? t.toISOString() : null
}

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
