/**
 * @module cpcb/feed
 * Feed identity + parsing for the CPCB CAAQMS ingestion: the data.gov.in
 * resource id and api-key resolution (env override → documented public sample
 * key), the cache window, the tolerant record parser (parseCpcbFeed), the
 * paged-feed accumulator (duplicate station+pollutant rows resolve to the
 * newest last_update) and the structured schema-drift report — an upstream
 * shape change is WARNED loudly at the ingestion boundary, never a crash or a
 * silent zero-data day. Dependency-free (env + console only).
 */

import { parseLastUpdateIst } from './mapping'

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
export const DATA_GOV_SAMPLE_KEY = '579b464db66ec23bdd000001cdd3946e44ce4aad7209ff7b23ac571b' // gitleaks:allow — this is data.gov.in's own published sample key from its API docs, not a secret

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
