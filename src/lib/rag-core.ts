/**
 * RAG core — pure, dependency-free helpers for the embedding pipeline.
 *
 * Everything here is deterministic and testable in isolation: the versioned
 * vector table semantics, cosine similarity, base64 Float32 packing, the
 * change-detection hash that keeps the embedder from re-running on unchanged
 * data, and the purge policy that keeps the store bounded. The DB-facing half
 * lives in rag.ts.
 */

/** Bump when the embedder model, dtype or text framing changes — every stored
 *  chunk older than this version becomes pending again and re-embeds lazily. */
export const EMBED_VERSION = 1

/** The embedding model these vectors were produced with — recorded next to
 *  EMBED_VERSION so a model change is a DATA migration (re-embed), never a
 *  silent config edit. Dimension must match EMBED_DIM exactly. */
export const EMBED_MODEL_NAME = 'Xenova/bge-small-en-v1.5'

export const EMBED_DIM = 384

/** Deterministic CPCB category → advice mapping (shared by the AQI briefs and
 *  the local SLM prompt). Tiny models copy this, they do not reason. */
export function adviceForCategory(category: string | undefined): string {
  const c = (category ?? '').toLowerCase()
  if (c.includes('severe') || c.includes('emergency') || c.includes('hazardous')) return 'Air is hazardous — everyone should stay indoors with purifiers and N95 masks outdoors.'
  if (c.includes('very poor') || c.includes('very unhealthy')) return 'Avoid outdoor exertion; wear N95 masks outside and keep sensitive family members indoors.'
  if (c.includes('poor') || c.includes('unhealthy')) return 'Shorten outdoor time, wear an N95 outdoors and move exercise indoors.'
  if (c.includes('moderate') || c.includes('moderately')) return 'Air is acceptable, but sensitive groups should limit long, intense outdoor effort.'
  if (c.includes('satisfactory')) return 'Air is comfortable for most people; sensitive groups can go outdoors normally.'
  if (c.includes('good')) return 'Air is clean — enjoy outdoor activities freely.'
  return 'Check the dashboard for the cleanest window before planning outdoor time.'
}

/** BGE s2p prefix — MUST wrap retrieval QUERIES (never documents). */
export const RAG_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: '

/** Chunk kinds. City-scale and AI-output text is PUBLIC (retrievable for any
 *  asker); `family-note` is the PRIVATE per-owner kind (v4.11): family
 *  profiles live in the vector store as per-user clusters — scope
 *  `user:<uid>`, owner-filtered at retrieval time — and the member NAME never
 *  rides in an embedding (the embedding text is de-identified, the name stays
 *  AES-256-GCM encrypted beside the vector, decrypted only for the owner). */
export type RagKind = 'ai-answer' | 'aqi-brief' | 'briefing' | 'insight' | 'knowledge' | 'family-note'

export const RAG_KINDS: RagKind[] = ['ai-answer', 'aqi-brief', 'briefing', 'insight', 'knowledge', 'family-note']

/** Kinds whose chunks are PRIVATE per owner — never served across accounts,
 *  not even when a query vector happens to land close to them. */
export const PRIVATE_KINDS: RagKind[] = ['family-note']

export function isPrivateKind(kind: string): boolean {
  return (PRIVATE_KINDS as string[]).includes(kind)
}

export function isRagKind(v: string): v is RagKind {
  return (RAG_KINDS as string[]).includes(v)
}

/** Deterministic row id: kind:key (one chunk per logical thing, upserted). */
export function chunkId(kind: string, key: string): string {
  return `${kind}:${key}`
}

/** Stable content hash — upserts skip embedding when the text did not change. */
export function bodyHash(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    h1 ^= text.charCodeAt(i)
    h1 = Math.imul(h1, 0x01000193)
    h2 = (h2 + text.charCodeAt(i) * (i + 7)) | 0
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`
}

/** Pack a Float32 vector into a Hrana-safe TEXT cell (base64 of little-endian f32). */
export function encodeVector(vec: Float32Array): string {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString('base64')
}

export function decodeVector(b64: string): Float32Array | null {
  try {
    const buf = Buffer.from(b64, 'base64')
    if (buf.length === 0 || buf.length % 4 !== 0) return null
    const vec = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
    // a malformed/corrupt embedding must be REJECTED, not silently ranked:
    // NaN/Infinity poison every cosine score downstream
    for (let i = 0; i < vec.length; i++) {
      if (!Number.isFinite(vec[i])) return null
    }
    return vec
  } catch {
    return null
  }
}

/** Pure + tested: is this a usable query/document vector — exact dimension,
 *  finite values, non-zero norm? (Embeddings are L2-normalised at embed
 *  time; a zero vector would make every similarity score meaningless.) */
export function isValidVector(vec: ArrayLike<number> | null | undefined, dim: number = EMBED_DIM): boolean {
  if (!vec || vec.length !== dim) return false
  let normSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]
    if (!Number.isFinite(v)) return false
    normSq += v * v
  }
  return normSq > 0
}

/** Cosine similarity — inputs are L2-normalised at embed time, so this is a
 *  plain dot product. Vectors of DIFFERENT dimensions are rejected with 0:
 *  comparing on a shared prefix (the old Math.min behaviour) silently
 *  produces meaningless rankings. */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return 0
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i]
  return dot
}

/* ------------------------------------------------------- decoded-vector cache */

/**
 * Bounded decode cache for the retrieval path (v1.0.0 throughput work):
 * decoding a base64 Float32 vector is pure CPU, and `rankRows` used to redo
 * it for up to every candidate row on EVERY query. The cache is keyed by row
 * id and capped; a corrupted vector is never cached (decodeVector already
 * rejects non-finite values). Module-level but content-addressed by id+hash
 * of the encoded string — deterministic behaviour for callers, including
 * tests that build fresh rows with the same id.
 */
const DECODE_CACHE_MAX = 4_000
const decodeCache = new Map<string, Float32Array>()

function cachedDecode(id: string, embedding: string): Float32Array | null {
  const key = `${id}:${embedding.length}:${embedding.slice(-24)}`
  const hit = decodeCache.get(key)
  if (hit) return hit
  const vec = decodeVector(embedding)
  if (vec) {
    if (decodeCache.size >= DECODE_CACHE_MAX) {
      const oldest = decodeCache.keys().next().value
      if (oldest !== undefined) decodeCache.delete(oldest)
    }
    decodeCache.set(key, vec)
  }
  return vec
}

/** Test/ops hook — drops the decode cache. */
export function __resetDecodeCacheForTests(): void {
  decodeCache.clear()
}

export interface RagRow {
  id: string
  kind: string
  key: string
  title: string
  body: string
  scope: string
  bodyHash: string
  embedding: string | null
  embVersion: number
  updatedAt: string
}

/** A stored row needs re-embedding when the version moved or the vector is missing. */
export function rowStale(row: Pick<RagRow, 'embedding' | 'embVersion'>): boolean {
  return !row.embedding || Math.round(row.embVersion) < EMBED_VERSION
}

/** Pure + tested: rank rows for one query — scope-exact first, then kind order,
 *  then cosine. minScore keeps weak matches out of the prompt.
 *
 *  OWNER SCOPING (v4.11): rows of a PRIVATE kind (family-note) are only ever
 *  ranked when `ownerScope` matches the row's scope EXACTLY — the same guard
 *  the SQL layer applies, repeated here so a corrupted row, a wrong WHERE
 *  clause or a future caller cannot leak another account's cluster. With no
 *  ownerScope, private rows are dropped unconditionally (guests see zero
 *  family data). */
export function rankRows(
  queryVec: ArrayLike<number>,
  rows: RagRow[],
  opts: { kinds?: string[]; scope?: string | null; ownerScope?: string | null; topK?: number; minScore?: number } = {},
): Array<{ row: RagRow; score: number }> {
  if (!isValidVector(queryVec)) return [] // a malformed query ranks nothing
  const topK = opts.topK ?? 4
  const minScore = opts.minScore ?? 0.12
  const kinds = opts.kinds && opts.kinds.length ? new Set(opts.kinds) : null
  const scored: Array<{ row: RagRow; score: number }> = []
  for (const row of rows) {
    if (!row.embedding || Math.round(row.embVersion) !== EMBED_VERSION) continue
    if (kinds && !kinds.has(row.kind)) continue
    if (isPrivateKind(row.kind) && (!opts.ownerScope || row.scope !== opts.ownerScope)) continue
    const vec = cachedDecode(row.id, row.embedding)
    if (!vec || vec.length !== EMBED_DIM) continue
    let score = cosine(queryVec, vec)
    if (opts.scope && row.scope && row.scope === opts.scope) score += 0.08 // same-place boost
    if (score >= minScore) scored.push({ row, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, topK)
}

/** Pure + tested: pick rows to drop so the store stays bounded — volatile
 *  kinds age out first, then oldest-updated across the remainder. */
export function selectPurge(rows: RagRow[], caps: { total: number; volatileDays: number; volatileKinds: string[] }, now = Date.now()): string[] {
  const kill = new Set<string>()
  const volatileCutoff = now - caps.volatileDays * 86_400_000
  for (const r of rows) {
    if (caps.volatileKinds.includes(r.kind)) {
      const ts = Date.parse(r.updatedAt) || 0
      if (ts > 0 && ts < volatileCutoff) kill.add(r.id)
    }
  }
  const rest = rows
    .filter((r) => !kill.has(r.id))
    .sort((a, b) => (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0))
  let overflow = rest.length - caps.total
  for (const r of rest) {
    if (overflow <= 0) break
    kill.add(r.id)
    overflow--
  }
  return [...kill]
}

/** Compact, embedding-friendly one-line summary of a fresh air snapshot.
 *  Deliberately EXCLUDES timestamps: the body hash must change only when the
 *  AQI numbers/categories themselves move, or every refresh would re-embed.
 *  The category-derived advice keywords make the brief MATCHABLE against
 *  real user questions ("can I run today?") — without them BGE scores
 *  AQI telegraph-speak below irrelevant sentences. */
export function aqiBriefBody(input: {
  label?: string
  aqi?: number
  category?: string
  dominant?: string
  trend?: string
  bestWindow?: string | null
}): string {
  const parts: string[] = []
  if (input.label) parts.push(input.label)
  if (input.aqi != null && Number.isFinite(input.aqi)) parts.push(`AQI ${Math.round(input.aqi)}`)
  if (input.category) parts.push(input.category)
  const advice = adviceForCategory(input.category)
  if (advice) parts.push(advice)
  if (input.dominant && input.dominant !== '-') parts.push(`dominant pollutant ${input.dominant}`)
  if (input.trend) parts.push(`${input.trend} trend`)
  if (input.bestWindow) parts.push(`cleanest window ${input.bestWindow}`)
  return parts.join(' · ').slice(0, 400)
}

/** Extract a compact scope slug from a data-store cache key ("data:aq:28.61,77.23"). */
export function scopeFromDataKey(key: string): string {
  return key.startsWith('data:') ? key.slice(5) : key
}
