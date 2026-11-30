/**
 * RAG core tests — the pure half of the embedding pipeline: vector packing,
 * change-detection hashing, ranking, staleness and the purge policy. The
 * DB-facing half is exercised by the smoke run + e2e (which disables RAG).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  EMBED_VERSION,
  chunkId,
  bodyHash,
  encodeVector,
  decodeVector,
  cosine,
  rowStale,
  rankRows,
  selectPurge,
  aqiBriefBody,
  scopeFromDataKey,
  adviceForCategory,
} from '../../src/lib/rag-core'
import type { RagRow } from '../../src/lib/rag-core'

function row(over: Partial<RagRow>): RagRow {
  return {
    id: 'knowledge:test',
    kind: 'knowledge',
    key: 'test',
    title: 'T',
    body: 'B',
    scope: '',
    bodyHash: '',
    embedding: encodeVector(new Float32Array(384).fill(0.1)),
    embVersion: EMBED_VERSION,
    updatedAt: new Date().toISOString(),
    ...over,
  }
}

test('chunkId is deterministic and namespaced per kind', () => {
  assert.equal(chunkId('aqi-brief', 'aq:1,2'), 'aqi-brief:aq:1,2')
  assert.equal(chunkId('aqi-brief', 'aq:1,2'), chunkId('aqi-brief', 'aq:1,2'))
  assert.notEqual(chunkId('ai-answer', 'x'), chunkId('aqi-brief', 'x'))
})

test('bodyHash is stable for identical text and changes with any edit', () => {
  const a = bodyHash('Delhi AQI 338 Very Poor')
  assert.equal(a, bodyHash('Delhi AQI 338 Very Poor'))
  assert.notEqual(a, bodyHash('Delhi AQI 339 Very Poor'))
  assert.notEqual(a, bodyHash('delhi aqi 338 very poor'))
})

test('vector base64 roundtrip survives (and rejects garbage)', () => {
  const v = new Float32Array(384)
  v[0] = 0.25
  v[383] = -1.5
  const back = decodeVector(encodeVector(v))
  assert.ok(back && back.length === 384)
  assert.equal(back![0], 0.25)
  assert.equal(back![383], -1.5)
  assert.equal(decodeVector('not-base64!!'), null)
  assert.equal(decodeVector(''), null)
})

test('cosine on normalised vectors behaves like similarity', () => {
  const a = new Float32Array(384)
  a[0] = 1
  const b = new Float32Array(384)
  b[0] = 1
  const c = new Float32Array(384)
  c[1] = 1
  assert.equal(cosine(a, b), 1)
  assert.equal(cosine(a, c), 0)
})

test('rowStale flags missing vectors and old versions', () => {
  assert.equal(rowStale({ embedding: null, embVersion: EMBED_VERSION }), true)
  assert.equal(rowStale({ embedding: 'abc', embVersion: EMBED_VERSION - 1 }), true)
  assert.equal(rowStale({ embedding: 'abc', embVersion: EMBED_VERSION }), false)
})

test('rankRows filters, boosts scope and honours minScore/topK', () => {
  const q = new Float32Array(384)
  q[0] = 1
  const near = row({ id: 'k:near', kind: 'knowledge', embedding: encodeVector(q) })
  const far = row({ id: 'k:far', kind: 'knowledge', embedding: encodeVector(new Float32Array(384).fill(0)) })
  const stale = row({ id: 'k:stale', kind: 'knowledge', embedding: encodeVector(q), embVersion: EMBED_VERSION - 1 })
  const otherKind = row({ id: 'a:other', kind: 'ai-answer', embedding: encodeVector(q) })
  const hits = rankRows(q, [near, far, stale, otherKind], { kinds: ['knowledge'], topK: 2, minScore: 0.05 })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].row.id, 'k:near')
  // scope boost lifts an equal-scored same-scope row above a different-scope one
  const scoped = row({ id: 'aq:scoped', kind: 'aqi-brief', scope: 'aq:28.61,77.23', embedding: encodeVector(q) })
  const unscoped = row({ id: 'aq:other', kind: 'aqi-brief', scope: 'aq:19.07,72.87', embedding: encodeVector(q) })
  const boosted = rankRows(q, [unscoped, scoped], { scope: 'aq:28.61,77.23', minScore: 0.05 })
  assert.equal(boosted[0].row.id, 'aq:scoped')
})

test('selectPurge ages out volatile kinds first, then enforces the total cap', () => {
  const now = Date.now()
  const old = new Date(now - 20 * 86_400_000).toISOString()
  const fresh = new Date(now - 1 * 86_400_000).toISOString()
  const rows: RagRow[] = [
    row({ id: 'aq:old', kind: 'aqi-brief', updatedAt: old }),
    row({ id: 'aq:fresh', kind: 'aqi-brief', updatedAt: fresh }),
    row({ id: 'kn:old', kind: 'knowledge', updatedAt: old }), // knowledge never ages out by time
    row({ id: 'kn:keep', kind: 'knowledge', updatedAt: fresh }),
  ]
  let kill = selectPurge(rows, { total: 10, volatileDays: 10, volatileKinds: ['aqi-brief'] }, now)
  assert.deepEqual(kill, ['aq:old'])
  // total cap: keep 3 → the oldest remaining row goes
  kill = selectPurge(rows, { total: 3, volatileDays: 10, volatileKinds: ['aqi-brief'] }, now)
  assert.ok(kill.includes('aq:old'))
  assert.equal(kill.length, 1)
})

test('aqiBriefBody embeds band advice for matchability and never embeds timestamps', () => {
  const body = aqiBriefBody({ label: 'Delhi', aqi: 338.4, category: 'Very Poor', dominant: 'PM2.5', trend: 'improving', bestWindow: '13:00-16:00' })
  assert.ok(body.includes('AQI 338'), 'aqi rounded')
  assert.ok(body.includes('N95'), 'band advice keywords present')
  assert.ok(body.includes('PM2.5'))
  assert.ok(!/min(ute)?s? ago/i.test(body), 'no volatile timestamps (hash stability)')
  const minimal = aqiBriefBody({ aqi: 42, category: 'Good' })
  assert.ok(minimal.includes('clean'))
})

test('scopeFromDataKey strips the data: prefix', () => {
  assert.equal(scopeFromDataKey('data:aq:28.61,77.23'), 'aq:28.61,77.23')
  assert.equal(scopeFromDataKey('other'), 'other')
})

test('adviceForCategory stays deterministic (used in stored briefs)', () => {
  assert.equal(adviceForCategory('Very Poor'), adviceForCategory('Very Poor'))
  assert.equal(adviceForCategory('Good'), adviceForCategory('Good'))
})

/* -------------------------------------------------- owner scoping (v4.11) */

test('PRIVATE kind rows are dropped when no ownerScope is given (guests see zero family data)', () => {
  const q = new Float32Array(384).fill(0.1)
  const rows = [
    row({ id: 'knowledge:a', kind: 'knowledge' }),
    row({ id: 'family-note:user:u1:m1', kind: 'family-note', scope: 'user:u1' }),
  ]
  const ranked = rankRows(q, rows, {})
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].row.kind, 'knowledge')
})

test('a family-note is retrievable ONLY by its own owner — cross-owner access is impossible', () => {
  const q = new Float32Array(384).fill(0.1)
  const rows = [
    row({ id: 'family-note:user:u1:m1', kind: 'family-note', scope: 'user:u1' }),
    row({ id: 'family-note:user:u2:m1', kind: 'family-note', scope: 'user:u2' }),
  ]
  const owner1 = rankRows(q, rows, { ownerScope: 'user:u1' })
  assert.equal(owner1.length, 1)
  assert.equal(owner1[0].row.scope, 'user:u1')
  const owner2 = rankRows(q, rows, { ownerScope: 'user:u2' })
  assert.equal(owner2.length, 1)
  assert.equal(owner2[0].row.scope, 'user:u2')
})

test('owner-scoped retrieval keeps public kinds available to every asker', () => {
  const q = new Float32Array(384).fill(0.1)
  const rows = [
    row({ id: 'knowledge:a', kind: 'knowledge', scope: 'aq:28.61,77.23' }),
    row({ id: 'aqi-brief:aq:28.61,77.23', kind: 'aqi-brief', scope: 'aq:28.61,77.23' }),
    row({ id: 'family-note:user:u1:m1', kind: 'family-note', scope: 'user:u1' }),
  ]
  const ranked = rankRows(q, rows, { ownerScope: 'user:u1', topK: 4 })
  assert.ok(ranked.some((r) => r.row.kind === 'family-note'))
  assert.ok(ranked.some((r) => r.row.kind === 'knowledge'))
  assert.ok(ranked.some((r) => r.row.kind === 'aqi-brief'))
})

test('a corrupted private row with a wrong scope can never be ranked even WITH the owner scope', () => {
  const q = new Float32Array(384).fill(0.1)
  const rows = [
    row({ id: 'family-note:evil', kind: 'family-note', scope: 'user:someone-else' }),
  ]
  assert.equal(rankRows(q, rows, { ownerScope: 'user:victim' }).length, 0)
})
