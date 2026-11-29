/**
 * RAG store — the triggered, incremental embedding pipeline.
 *
 * WHEN the embedder runs (by design, never on a timer alone):
 *   1. ai-store.dbAiPut   → every persisted AI answer (chat / briefing /
 *      insight) queues its text as an 'ai-answer' chunk (key = cache key)
 *   2. data-store.put     → every FRESH air snapshot persisted to the backend
 *      DB queues an 'aqi-brief' chunk; the body hash changes only when the
 *      numbers actually moved, so unchanged data costs zero embeddings
 *   3. ragTick            → the scheduler tick drains up to N pending chunks
 *      (bounded work per tick, never in the request path), re-embeds anything
 *      below EMBED_VERSION, seeds the static knowledge chunks once and purges
 *      beyond the caps
 *
 * HOW it stays cheap: one int8 BGE-small-en-v1.5 (q8, 384-dim) batched per tick,
 * embeddings stored base64 in the existing database, cosine ranking in JS
 * (the corpus is hundreds of rows, not millions) with a decoded-vector cache.
 *
 * PRIVACY: family profiles are NEVER embedded — names/conditions live only as
 * AES-256-GCM ciphertext in FamilyMember; the RAG store holds city-scale and
 * AI-output text only. Personalisation at answer time uses the live request
 * context, not stored PII.
 */
import { db, ensureSchema } from './db'
import {
  EMBED_VERSION,
  RAG_QUERY_PREFIX,
  aqiBriefBody,
  bodyHash,
  chunkId,
  decodeVector,
  encodeVector,
  rankRows,
  scopeFromDataKey,
  selectPurge,
  type RagKind,
  type RagRow,
} from './rag-core'
import { embedLocal } from './local-ai'

/* ------------------------------------------------------------- feature gate */

export function ragEnabled(): boolean {
  return (process.env.AERO_RAG ?? 'on').trim().toLowerCase() !== 'off'
}

const TICK_BUDGET = clampInt(process.env.AERO_RAG_TICK_BUDGET, 1, 64, 8)
const CAP_TOTAL = clampInt(process.env.AERO_RAG_MAX_ROWS, 200, 10_000, 2_000)
const VOLATILE_DAYS = 10 // aqi-brief / ai-answer age out after this
const VOLATILE_KINDS = ['aqi-brief', 'ai-answer']
const VECTOR_CACHE_MAX = 2_000

function clampInt(raw: string | undefined, min: number, max: number, dflt: number): number {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt
}

/* ------------------------------------------------------- decoded-vector LRU */

const g = globalThis as unknown as { ragVecs?: Map<string, { vec: Float32Array; at: number }> }

function vectorCache(): Map<string, { vec: Float32Array; at: number }> {
  if (!g.ragVecs) g.ragVecs = new Map()
  return g.ragVecs
}

function cachedVector(row: RagRow): Float32Array | null {
  if (!row.embedding) return null
  const cache = vectorCache()
  const hit = cache.get(row.id)
  if (hit && hit.vec.length === 384) return hit.vec
  const vec = decodeVector(row.embedding)
  if (!vec) return null
  if (cache.size >= VECTOR_CACHE_MAX) {
    // cheap eviction: drop the oldest quarter
    const keys = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, Math.floor(VECTOR_CACHE_MAX / 4))
    for (const [k] of keys) cache.delete(k)
  }
  cache.set(row.id, { vec, at: Date.now() })
  return vec
}

/* ------------------------------------------------------------ table plumbing */

let tableReady: Promise<void> | null = null

function ensureRagTable(): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      await ensureSchema()
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "RagChunk" (
           "id"        TEXT    NOT NULL PRIMARY KEY,
           "kind"      TEXT    NOT NULL,
           "key"       TEXT    NOT NULL,
           "title"     TEXT    NOT NULL DEFAULT '',
           "body"      TEXT    NOT NULL,
           "scope"     TEXT    NOT NULL DEFAULT '',
           "bodyHash"  TEXT    NOT NULL DEFAULT '',
           "embedding" TEXT,
           "embVersion" INTEGER NOT NULL DEFAULT 0,
           "updatedAt" TEXT    NOT NULL
         )`,
      )
      await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "RagChunk_kind_key" ON "RagChunk"("kind", "key")`)
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "RagChunk_updated_idx" ON "RagChunk"("updatedAt")`)
    })().catch((e) => {
      tableReady = null
      throw e
    })
  }
  return tableReady
}

function toRow(r: Record<string, unknown>): RagRow {
  return {
    id: String(r.id),
    kind: String(r.kind),
    key: String(r.key),
    title: String(r.title ?? ''),
    body: String(r.body ?? ''),
    scope: String(r.scope ?? ''),
    bodyHash: String(r.bodyHash ?? ''),
    embedding: r.embedding == null ? null : String(r.embedding),
    embVersion: Math.round(Number(r.embVersion) || 0),
    updatedAt: String(r.updatedAt ?? ''),
  }
}

/* ------------------------------------------------------------------ queue */

/**
 * Queue one chunk for embedding (fire-and-forget friendly). The row is
 * upserted with a NULL vector; the next ragTick embeds it. When the text did
 * not change (same body hash) AND a current-version vector exists, nothing
 * happens — unchanged AQI data or re-cached answers cost literally zero.
 */
export async function queueEmbed(kind: RagKind, key: string, title: string, body: string, scope = ''): Promise<boolean> {
  if (!ragEnabled()) return false
  const cleanBody = body.replace(/\s+/g, ' ').trim().slice(0, 600)
  if (!cleanBody || cleanBody.length < 24) return false
  try {
    await ensureRagTable()
    const id = chunkId(kind, key)
    const hash = bodyHash(cleanBody)
    const now = new Date().toISOString()
    const existing = (await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT bodyHash, embedding, embVersion FROM "RagChunk" WHERE id = ?`,
      id,
    )) as Array<{ bodyHash?: string; embedding?: string | null; embVersion?: number }>
    const prev = existing?.[0]
    const unchanged =
      prev &&
      prev.bodyHash === hash &&
      prev.embedding &&
      Math.round(Number(prev.embVersion) || 0) >= EMBED_VERSION
    if (unchanged) return false
    await db.$executeRawUnsafe(
      `INSERT INTO "RagChunk" ("id","kind","key","title","body","scope","bodyHash","embedding","embVersion","updatedAt")
       VALUES (?,?,?,?,?,?,?,NULL,0,?)
       ON CONFLICT("id") DO UPDATE SET
         "title"=excluded."title", "body"=excluded."body", "scope"=excluded."scope",
         "bodyHash"=excluded."bodyHash", "embedding"=NULL, "embVersion"=0, "updatedAt"=excluded."updatedAt"`,
      id, kind, key.slice(0, 160), (title || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      cleanBody, (scope || '').slice(0, 120), hash, now,
    )
    return true
  } catch (err) {
    console.warn('[rag] queue failed:', err instanceof Error ? err.message : err)
    return false
  }
}

/* --------------------------------------------------------------- tick */

export interface RagTickReport {
  enabled: boolean
  pending: number
  embedded: number
  seeded: boolean
  purged: number
  skipped?: 'disabled'
}

let tickRunning: Promise<RagTickReport> | null = null

/**
 * Drain the embedding queue (bounded), re-embed stale-version rows, seed the
 * static knowledge chunks once, purge beyond caps. Safe to call from every
 * scheduler tick; concurrent invocations collapse into one.
 */
export function ragTick(max = TICK_BUDGET): Promise<RagTickReport> {
  if (!ragEnabled()) return Promise.resolve({ enabled: false, pending: 0, embedded: 0, seeded: false, purged: 0, skipped: 'disabled' })
  if (tickRunning) return tickRunning
  tickRunning = runTick(max)
    .catch((err) => {
      console.warn('[rag] tick failed:', err instanceof Error ? err.message : err)
      return { enabled: true, pending: 0, embedded: 0, seeded: false, purged: 0 }
    })
    .finally(() => {
      tickRunning = null
    })
  return tickRunning
}

async function runTick(max: number): Promise<RagTickReport> {
  await ensureRagTable()
  const seeded = await seedKnowledge()
  const pendingRows = (await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT id, kind, key, title, body, scope, bodyHash, embedding, embVersion, updatedAt
       FROM "RagChunk"
      WHERE embedding IS NULL OR embVersion < ?
      ORDER BY updatedAt ASC
      LIMIT ?`,
    EMBED_VERSION, Math.max(1, max),
  )) as Array<Record<string, unknown>>
  const rows = pendingRows.map(toRow)
  let embedded = 0
  if (rows.length) {
    const vectors = await embedLocal(rows.map((r) => frameText(r)))
    for (let i = 0; i < rows.length; i++) {
      const vec = vectors[i]
      if (!vec || vec.length !== 384) continue
      await db.$executeRawUnsafe(
        `UPDATE "RagChunk" SET "embedding" = ?, "embVersion" = ?, "updatedAt" = ? WHERE "id" = ?`,
        encodeVector(vec), EMBED_VERSION, new Date().toISOString(), rows[i].id,
      )
      embedded++
    }
  }
  const purged = await purge()
  return { enabled: true, pending: rows.length, embedded, seeded, purged }
}

/** Embedding framing: kind + title lead the text so kind-differentiated content separates. */
function frameText(r: RagRow): string {
  const head = r.kind === 'knowledge' || r.kind === 'aqi-brief' ? `${r.title ? r.title + ': ' : ''}` : ''
  return `${head}${r.body}`.slice(0, 520)
}

/* -------------------------------------------------------------- retrieval */

export interface RagHit {
  kind: string
  title: string
  body: string
  score: number
}

/** Retrieve the top-k grounded chunks for one query (kinds + scope filtered). */
export async function ragRetrieve(query: string, opts: { kinds?: string[]; scope?: string | null; topK?: number; minScore?: number } = {}): Promise<RagHit[]> {
  if (!ragEnabled() || !query.trim()) return []
  try {
    await ensureRagTable()
    const rows = (await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT id, kind, key, title, body, scope, bodyHash, embedding, embVersion, updatedAt
         FROM "RagChunk"
        WHERE embedding IS NOT NULL AND embVersion >= ?
        ORDER BY updatedAt DESC
        LIMIT 1200`,
      EMBED_VERSION,
    )) as Array<Record<string, unknown>>
    const candidates = rows.map(toRow).filter((r) => {
      const v = cachedVector(r)
      return v && v.length === 384
    })
    if (!candidates.length) return []
    // BGE s2p contract: the QUERY carries the prefix, documents never do
    const [qvec] = await embedLocal([RAG_QUERY_PREFIX + query.trim().slice(0, 300)])
    if (!qvec) return []
    return rankRows(qvec, candidates, opts).map(({ row, score }) => ({
      kind: row.kind,
      title: row.title,
      body: row.body,
      score: Math.round(score * 1000) / 1000,
    }))
  } catch (err) {
    console.warn('[rag] retrieve failed:', err instanceof Error ? err.message : err)
    return []
  }
}

/* ---------------------------------------------------- static knowledge seed */

const KNOWLEDGE: Array<{ key: string; title: string; body: string }> = [
  { key: 'scale-bands', title: 'CPCB AQI scale', body: 'CPCB National AQI runs 0-500: 0-50 Good, 51-100 Satisfactory, 101-200 Moderately polluted, 201-300 Poor, 301-400 Very Poor, 401-500 Severe. Above 300 everyone may feel effects; above 400 affects healthy people with serious health impacts.' },
  { key: 'who-2021', title: 'WHO 2021 guidelines', body: 'WHO 2021 daily guideline values: PM2.5 15 ug/m3, PM10 45 ug/m3, NO2 25 ug/m3, SO2 40 ug/m3, 8-hour O3 100 ug/m3, CO 4 mg/m3. Even moderate exceedances raise risk for children, seniors, pregnant people and those with asthma or heart disease.' },
  { key: 'mask-guidance', title: 'Mask guidance', body: 'Below AQI 100 no mask is needed outdoors. AQI 101-200: sensitive people may wear a cloth or surgical mask outdoors. AQI 201-300: wear a certified N95/FFP2 outdoors for longer than 15 minutes. AQI 301+: N95 for everyone outdoors; keep indoor windows closed and run a HEPA purifier if available.' },
  { key: 'pm25-health', title: 'PM2.5 health basics', body: 'PM2.5 particles are under 2.5 micrometres, penetrate deep into lungs and enter blood; long-term exposure raises heart and respiratory disease risk. Cigarette equivalence: roughly 22 ug/m3 PM2.5 per day approximates the dose of one cigarette.' },
  { key: 'indoor-tips', title: 'Indoor air tips', body: 'Indoor air is typically 30-60 percent of outdoor PM2.5 with windows closed. Keep windows shut during Poor+ hours, run HEPA purifiers on medium, avoid smoke, candles and incense, and ventilate briefly during the cleanest window the dashboard shows.' },
  { key: 'timing', title: 'Daily pollution rhythm', body: 'Urban PM2.5 usually peaks late night to early morning (00:00-09:00) and near evening traffic (19:00-23:00); late morning to mid-afternoon is typically cleanest. Plan outdoor exercise and school commutes around the cleanest window.' },
  { key: 'ozone', title: 'Ozone basics', body: 'Ground-level O3 forms from traffic and sunlight, peaks on hot afternoons rather than at night, and irritates airways even at moderate AQI. Limit outdoor exertion on high-O3 afternoons, especially for children and people with asthma.' },
  { key: 'sources', title: 'Common urban sources', body: 'Dominant urban PM sources: road and construction dust, vehicle exhaust, industry and power plants, crop-residue burning in the north-west in winter, and secondary chemistry. The dominant pollutant matters: PM2.5 drives health risk; NO2 tracks traffic; O3 tracks sun.' },
]

/** Idempotently upsert the static knowledge chunks (one-time embed per version). */
async function seedKnowledge(): Promise<boolean> {
  let seeded = false
  for (const k of KNOWLEDGE) {
    try {
      const changed = await queueEmbed('knowledge', k.key, k.title, k.body)
      seeded = seeded || changed
    } catch {
      /* best-effort */
    }
  }
  return seeded
}

/* ------------------------------------------------------------------- purge */

async function purge(): Promise<number> {
  try {
    const rows = (await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT id, kind, updatedAt FROM "RagChunk"`,
    )) as Array<Record<string, unknown>>
    const mapped = rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      updatedAt: String(r.updatedAt ?? ''),
      bodyHash: '',
      embedding: null,
      embVersion: 0,
      key: '',
      title: '',
      body: '',
      scope: '',
    })) as RagRow[]
    const kill = selectPurge(mapped, { total: CAP_TOTAL, volatileDays: VOLATILE_DAYS, volatileKinds: VOLATILE_KINDS })
    for (const id of kill) {
      await db.$executeRawUnsafe(`DELETE FROM "RagChunk" WHERE id = ?`, id)
      vectorCache().delete(id)
    }
    return kill.length
  } catch {
    return 0
  }
}

/* ------------------------------------------------------------ data triggers */

/**
 * Called from data-store.put for every FRESH air snapshot that lands in the
 * backend DB — the "new AQI data entered" trigger. The payload is the
 * buildAirQuality object; only the summary line is stored (city-scale, no PII).
 */
export function queueAqiBriefFromCache(key: string, payload: unknown): void {
  try {
    if (!ragEnabled() || !key.startsWith('data:aq:')) return
    const p = (payload ?? {}) as {
      city?: { name?: string; id?: string }
      aqi?: number
      category?: { label?: string } | string
      dominant?: { name?: string } | string | null
      trend?: { direction?: string } | null
      bestWindow?: { pretty?: string; start?: string; end?: string } | null
      source?: { kind?: string }
    }
    const cat = typeof p.category === 'object' ? p.category?.label : (p.category ?? undefined)
    const dominant = (typeof p.dominant === 'object' && p.dominant ? p.dominant.name : (p.dominant ?? undefined)) ?? undefined
    const trendDir = typeof p.trend?.direction === 'string' ? p.trend.direction : undefined
    const win =
      typeof p.bestWindow === 'object' && p.bestWindow
        ? p.bestWindow.pretty || (p.bestWindow.start && p.bestWindow.end ? `${p.bestWindow.start}-${p.bestWindow.end}` : null)
        : null
    const body = aqiBriefBody({
      label: p.city?.name,
      aqi: p.aqi,
      category: cat,
      dominant,
      trend: trendDir,
      bestWindow: win,
    })
    if (body.length < 24) return
    const scope = scopeFromDataKey(key)
    const src = p.source?.kind === 'station' ? ' (CPCB ground station)' : p.source?.kind === 'model' ? ' (CAMS model)' : ''
    void queueEmbed('aqi-brief', scope, p.city?.name ?? '', `${body}${src}`, scope).catch(() => undefined)
  } catch {
    /* never let RAG break the data path */
  }
}

/** Called from ai-store.dbAiPut for every persisted AI answer. */
export function queueAiAnswerEmbed(key: string, text: string): void {
  try {
    if (!ragEnabled()) return
    const body = text.replace(/\s+/g, ' ').trim()
    if (body.length < 24) return
    void queueEmbed('ai-answer', key, body.slice(0, 80), body).catch(() => undefined)
  } catch {
    /* never let RAG break the AI path */
  }
}
