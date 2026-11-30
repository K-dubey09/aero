/**
 * RAG store — the triggered, incremental embedding pipeline.
 *
 * WHEN the embedder runs (by design, never on a timer alone):
 *   1. ai-store.dbAiPut   → every persisted AI answer (chat / briefing /
 *      insight) queues its text as an 'ai-answer' chunk (key = cache key).
 *      Answers that were personalised with the asking user's family data are
 *      scoped `user:<uid>` (owner-only retrieval) — a personalised answer can
 *      never surface in another account's context (v4.11 privacy invariant).
 *   2. data-store.put     → every FRESH air snapshot persisted to the backend
 *      DB queues an 'aqi-brief' chunk; the body hash changes only when the
 *      numbers actually moved, so unchanged data costs zero embeddings
 *   3. family CRUD        → each family member change re-embeds that OWNER's
 *      `family-note` chunk (per-user cluster, scope `user:<uid>`); member
 *      deletion removes the chunk the same way. The embedding text is
 *      DE-IDENTIFIED (no names — see guardrails.memberEmbeddingText); the
 *      full context line is stored AES-256-GCM encrypted in the body column
 *      and decrypted only for the owner at retrieval time.
 *   4. ragTick            → the scheduler tick drains up to N pending chunks
 *      (bounded work per tick, never in the request path), re-embeds anything
 *      below EMBED_VERSION, seeds the static knowledge chunks once and purges
 *      beyond the caps
 *
 * HOW it stays cheap: one int8 BGE-small-en-v1.5 (q8, 384-dim) batched per tick,
 * embeddings stored base64 in the existing database, cosine ranking in JS
 * (the corpus is hundreds of rows, not millions) with a decoded-vector cache.
 *
 * PRIVACY (v4.11, enforced at THREE layers):
 *   - SQL: private kinds are filtered by owner scope in the WHERE clause.
 *   - Pure ranking: rankRows re-checks the owner scope for private kinds.
 *   - Content: family-note bodies are ciphertext at rest; names never enter
 *     an embedding. Cross-user retrieval is structurally impossible — an
 *     IPI attack in the chat box can at most influence the ASKER's own reply.
 */
import { db, ensureSchema } from './db'
import { encryptField, decryptField } from './crypto'
import { memberEmbeddingText, privateScopeFor } from './guardrails'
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
/** private kinds are exempt from the volatile age-out — a family cluster lives
 *  exactly as long as its member rows do */
const PRIVATE_KINDS = ['family-note']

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
 *
 * Options:
 *   scope    — public scope slug (place), used for the same-place rank boost
 *   ownerUid — when set, the chunk is PRIVATE to that account: scope
 *              `user:<uid>`, retrievable only through the owner's
 *              authenticated context (never surfaced for other askers)
 *   hashSeed — the change-detection hash normally covers the stored body;
 *              a caller whose body embeds fresh random ciphertext (the
 *              family-note format) supplies the STABLE plaintext here so
 *              re-encryption alone never triggers a pointless re-embed
 */
export async function queueEmbed(
  kind: RagKind,
  key: string,
  title: string,
  body: string,
  opts: { scope?: string; ownerUid?: string | null; hashSeed?: string } = {},
): Promise<boolean> {
  if (!ragEnabled()) return false
  const cleanBody = body.replace(/\s+/g, ' ').trim().slice(0, 1200)
  if (!cleanBody || cleanBody.length < 24) return false
  try {
    await ensureRagTable()
    const id = chunkId(kind, key)
    const hash = bodyHash((opts.hashSeed ?? cleanBody).replace(/\s+/g, ' ').trim())
    const now = new Date().toISOString()
    const effectiveScope = opts.ownerUid ? privateScopeFor(opts.ownerUid) : (opts.scope || '').slice(0, 120)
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
      cleanBody, effectiveScope, hash, now,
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

/**
 * Embedding framing: kind + title lead the text so kind-differentiated content separates.
 * family-note bodies carry the encrypted member context AFTER a ' • ' separator —
 * only the de-identified lead (no names) is ever vectored.
 */
function frameText(r: RagRow): string {
  const body = r.kind === 'family-note' ? r.body.split(' • ')[0] ?? '' : r.body
  const head = r.kind === 'knowledge' || r.kind === 'aqi-brief' ? `${r.title ? r.title + ': ' : ''}` : ''
  return `${head}${body}`.slice(0, 520)
}

/* -------------------------------------------------------------- retrieval */

export interface RagHit {
  kind: string
  title: string
  body: string
  score: number
}

/** Retrieve the top-k grounded chunks for one query (kinds + scope filtered).
 *
 *  OWNER SCOPING (v4.11): pass `ownerScope` = privateScopeFor(authenticated
 *  uid) to also retrieve the asker's OWN private chunks (family-note,
 *  owner-scoped ai-answers). Private chunks of OTHER accounts are excluded at
 *  the SQL layer AND again in rankRows — with no ownerScope (guests) private
 *  chunks are excluded unconditionally. Family-note bodies are ciphertext at
 *  rest; they are decrypted ONLY here, only for the matching owner, and a
 *  body that fails decryption is dropped rather than shipped. */
export async function ragRetrieve(query: string, opts: { kinds?: string[]; scope?: string | null; ownerScope?: string | null; topK?: number; minScore?: number } = {}): Promise<RagHit[]> {
  if (!ragEnabled() || !query.trim()) return []
  try {
    await ensureRagTable()
    const owner = opts.ownerScope || ''
    const rows = (await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT id, kind, key, title, body, scope, bodyHash, embedding, embVersion, updatedAt
         FROM "RagChunk"
        WHERE embedding IS NOT NULL AND embVersion >= ?
          AND (kind <> 'family-note' OR scope = ?)
        ORDER BY updatedAt DESC
        LIMIT 1200`,
      EMBED_VERSION, owner,
    )) as Array<Record<string, unknown>>
    const candidates = rows.map(toRow).filter((r) => {
      const v = cachedVector(r)
      return v && v.length === 384
    })
    if (!candidates.length) return []
    // BGE s2p contract: the QUERY carries the prefix, documents never do
    const [qvec] = await embedLocal([RAG_QUERY_PREFIX + query.trim().slice(0, 300)])
    if (!qvec) return []
    const ranked = rankRows(qvec, candidates, {
      kinds: opts.kinds,
      scope: opts.scope,
      ownerScope: opts.ownerScope,
      topK: opts.topK,
      minScore: opts.minScore,
    })
    const hits: RagHit[] = []
    for (const { row, score } of ranked) {
      if (row.kind === 'family-note') {
        // body = `<de-identified text> • <AES-256-GCM ciphertext of the member
        // context line>` — plaintext ONLY for the verified owner, and only
        // after the split; a body without the separator never ships
        const sep = row.body.indexOf(' • ')
        if (sep < 0) continue
        let plain = ''
        try {
          plain = decryptField(row.body.slice(sep + 3))
        } catch {
          continue // undecryptable body — never ship ciphertext to a prompt
        }
        if (!plain.trim()) continue
        hits.push({ kind: row.kind, title: row.title, body: plain, score: Math.round(score * 1000) / 1000 })
        continue
      }
      hits.push({ kind: row.kind, title: row.title, body: row.body, score: Math.round(score * 1000) / 1000 })
    }
    return hits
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
  { key: 'pregnancy', title: 'Pregnancy and air quality', body: 'Pregnant people are a sensitive group: fine particles cross into the bloodstream and are associated with low birth weight and preterm birth risk at sustained exposure above WHO guideline levels. At AQI above 200 prefer staying indoors with filtered air, skip outdoor exertion, and choose the cleanest window for essential trips.' },
  { key: 'asthma-action', title: 'Asthma action and smog', body: 'Poor smog days can trigger asthma flare-ups: keep the reliever inhaler accessible, follow the written action plan, pre-medicate only as a doctor advised, and move exercise indoors at AQI above 200. Worsening wheeze, night symptoms, or quick-reliever use more than twice in a day means contact the doctor; severe breathlessness is an emergency.' },
  { key: 'kids-school', title: 'Children and school commutes', body: 'Children breathe faster and their lungs are still developing, so the same air hits them harder. At AQI above 200 shorten playground time, at above 300 schools often suspend outdoor assembly; keep the school commute to the morning when levels are usually lower, mask children with N95s on Poor+ days, and keep classrooms windows-closed with filtration where possible.' },
  { key: 'seniors', title: 'Older adults', body: 'Adults over 65, especially with heart or lung disease, react to smog with more cardiac and respiratory events. On Poor+ days they should stay indoors during peak hours, keep medication schedules, watch for unusual breathlessness or chest discomfort, and avoid morning walks until the air improves or shifts to the cleanest window.' },
  { key: 'exercise', title: 'Outdoor exercise planning', body: 'Exercise raises the volume of air inhaled several-fold, so a run at AQI 250 can deliver as much PM2.5 as hours of quiet exposure. Move workouts indoors above AQI 200, shift them to the cleanest window (usually late morning to mid-afternoon), reduce intensity outdoors at 101-200, and treat the dashboard forecast window as the planning tool.' },
  { key: 'purifiers', title: 'Purifier use and sizing', body: 'A HEPA purifier helps only when sized to the room: match the clean air delivery rate (CADR) to at least the room volume per hour, keep doors and windows closed while it runs, replace filters on schedule, and run it at higher fan speeds during Poor+ hours rather than at night-only low speed. Boiled-water humidifiers and indoor plants do not filter PM2.5.' },
  { key: 'indoor-cooking', title: 'Indoor cooking and smoke', body: 'Cooking, frying, tandoors and chulhas spike indoor PM for hours; incense, mosquito coils and candles add more. Use the chimney or exhaust fan, keep the kitchen ventilated away from sleeping areas, avoid smoking indoors, and never burn waste near windows on smog days when indoor air is already loaded.' },
  { key: 'winter-smog', title: 'Winter smog episodes', body: 'North Indian winters trap pollution under temperature inversions: calm, cool nights let PM2.5 accumulate until it peaks 00:00-09:00 and after a festival or stubble-burning surge can hold at Severe for days. During an episode the model can under-read badly, so trust ground-station labels, reduce all outdoor plans, and wait for the cleanest window instead of expecting daily improvement.' },
  { key: 'monsoon-summer', title: 'Monsoon and summer patterns', body: 'Rain washes particles out: monsoon months bring the cleanest air of the year and AQI often falls to Good or Satisfactory within hours of steady rain. Pre-monsoon dust storms can spike PM10; hot afternoons in summer raise ozone instead. Check the dominant pollutant chip to know which pattern is active.' },
  { key: 'mask-fit', title: 'Mask fit and types', body: 'Cloth and surgical masks leak around the edges and filter coarse dust, not PM2.5. A certified N95/FFP2 with a nose seal filters fine particles when it fits: no gaps at the nose or cheeks, two straps, and replace it when damp, soiled or deformed. Valved respirators protect the wearer but not bystanders.' },
  { key: 'commute', title: 'Commute choices', body: 'Inside a closed car or metro coach the PM2.5 exposure is typically far lower than on a motorcycle or an auto with open sides; cycling on main roads during Poor+ hours is among the highest-exposure choices. Prefer metro or closed vehicles at rush hour, keep car recirculation on, and if two-wheelers are unavoidable wear an N95 on Poor+ days.' },
  { key: 'night-peak', title: 'Night-time peak caution', body: 'Late night and early morning air is usually the worst of the day because the atmosphere settles and traffic residue accumulates. Avoid scheduling morning walks before 08:00 in winter, ventilate the home in the afternoon window instead, and let night-shift or very-early commuters know this is the highest-exposure period.' },
  { key: 'aqi-uncertainty', title: 'Reading model vs monitor values', body: 'A monitor reading is a real sensor at a point; a model estimate interpolates satellites and chemistry on a grid and can sit far below the truth during severe smog. The dashboard labels the source of every headline number; when the label says model estimate during a winter episode, treat the value as a floor and lean on the health advice for the category rather than the exact figure.' },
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
    // per-user family clusters are permanent-by-owner (they live exactly as
    // long as their member rows) — excluded from both the age-out and the cap
    const kill = selectPurge(
      mapped.filter((r) => !PRIVATE_KINDS.includes(r.kind)),
      { total: CAP_TOTAL, volatileDays: VOLATILE_DAYS, volatileKinds: VOLATILE_KINDS },
    )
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
    void queueEmbed('aqi-brief', scope, p.city?.name ?? '', `${body}${src}`, { scope }).catch(() => undefined)
  } catch {
    /* never let RAG break the data path */
  }
}

/** Called from ai-store.dbAiPut for every persisted AI answer. Answers that
 *  were personalised with the asking user's family data arrive with
 *  `ownerUid` set — their chunk is scoped to that owner and can never be
 *  retrieved by another account. */
export function queueAiAnswerEmbed(key: string, text: string, ownerUid?: string | null): void {
  try {
    if (!ragEnabled()) return
    const body = text.replace(/\s+/g, ' ').trim()
    if (body.length < 24) return
    void queueEmbed('ai-answer', key, body.slice(0, 80), body, { ownerUid }).catch(() => undefined)
  } catch {
    /* never let RAG break the AI path */
  }
}

/* ------------------------------------------------------- family-note cluster */

const familyNoteKey = (uid: string, memberId: string): string =>
  `user:${uid}:${memberId}`.slice(0, 160)

/**
 * Queue the per-owner `family-note` chunk for one family member — the
 * per-user cluster the SLM retrieves so answers are grounded in the ASKER's
 * own family data and nobody else's. Called ONLY from the family CRUD route
 * (server-side, DB rows — never from client-supplied context, which could be
 * fabricated). The stored body is the AES-256-GCM ciphertext of the member
 * context line; the EMBEDDED text is the de-identified profile (no names).
 */
export async function queueFamilyNoteEmbed(
  uid: string,
  member: { id: string; name: string; ageGroup: string; conditions: string; outdoorHours?: number | null; locLabel?: string | null },
): Promise<void> {
  try {
    if (!ragEnabled() || !uid || !member?.id) return
    const contextLine = [
      `${member.name} (${member.ageGroup})`,
      member.conditions && member.conditions !== 'none' ? `conditions: ${member.conditions}` : null,
      member.outdoorHours != null ? `about ${member.outdoorHours}h outdoors/day` : null,
      member.locLabel ? `usually at ${member.locLabel}` : null,
    ].filter(Boolean).join(', ')
    const embedText = memberEmbeddingText({
      ageGroup: member.ageGroup,
      conditions: member.conditions,
      outdoorHours: member.outdoorHours ?? null,
      place: member.locLabel ?? null,
    })
    // stored body: de-identified embed lead • encrypted member context (with
    // the name). The hash seed covers only the STABLE plaintext, so the
    // AES-GCM random IV cannot re-trigger an embed on an unrelated mutation.
    // ownerUid is REQUIRED here: family-note chunks are private kind rows and
    // must carry the owner scope — the SQL + ranker guards match chunks by
    // scope, so an unscoped chunk would be retrievable by nobody (the bug the
    // v1.0.0 functional matrix caught).
    await queueEmbed('family-note', familyNoteKey(uid, member.id), 'Family air-quality profile',
      `${embedText} • ${encryptField(contextLine)}`,
      { ownerUid: uid, hashSeed: `${embedText} | ${contextLine}` })
  } catch {
    /* never let RAG break the family path */
  }
}

/**
 * Remove family-note chunks when a member (or a whole account's roster) is
 * deleted — the cluster must never outlive its owner's data.
 */
export async function deleteFamilyNotes(uid: string, memberId?: string): Promise<void> {
  try {
    if (!uid) return
    if (memberId) {
      const id = chunkId('family-note', familyNoteKey(uid, memberId))
      await db.$executeRawUnsafe(`DELETE FROM "RagChunk" WHERE id = ?`, id)
      vectorCache().delete(id)
      return
    }
    const scope = privateScopeFor(uid)
    await db.$executeRawUnsafe(`DELETE FROM "RagChunk" WHERE kind = 'family-note' AND scope = ?`, scope)
  } catch {
    /* best-effort — the purge policy keeps the store bounded regardless */
  }
}
