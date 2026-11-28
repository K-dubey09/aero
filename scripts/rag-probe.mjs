#!/usr/bin/env node
/**
 * RAG integration probe — exercises the DB-facing half end to end against a
 * real SQLite file: ensure table → queue chunks → tick (embed + persist) →
 * retrieve. Proves the trigger pipeline works before it ever runs on Turso.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

process.env.DATABASE_URL = `file:${join(mkdtempSync(join(tmpdir(), 'aero-rag-')), 'rag.db')}`
process.env.AERO_LOCAL_SLM = 'off' // embedder only — no SLM load here

const { ragTick, ragRetrieve, queueEmbed, queueAqiBriefFromCache } = await import('../src/lib/rag.ts')
const { EMBED_VERSION } = await import('../src/lib/rag-core.ts')

let t = Date.now()
const seeded = await ragTick(8)
console.log(`[rag] tick 1: seeded=${seeded.seeded} embedded=${seeded.embedded} (${Date.now() - t}ms)`)

// idempotence: a second tick with nothing changed must embed nothing
t = Date.now()
const again = await ragTick(8)
console.log(`[rag] tick 2: embedded=${again.embedded} (must be 0) (${Date.now() - t}ms)`)
if (again.embedded !== 0) {
  console.error('[rag] FAIL — unchanged data re-embedded (hash dedupe broken)')
  process.exit(1)
}

// the AQI trigger path: a fresh snapshot lands in the backend store
queueAqiBriefFromCache('data:aq:28.61,77.23', {
  city: { name: 'Delhi', id: 'delhi' },
  aqi: 338.4,
  category: { label: 'Very Poor' },
  dominant: { name: 'PM2.5' },
  trend: { direction: 'improving' },
  bestWindow: { pretty: '13:00-16:00' },
  source: { kind: 'station' },
})
t = Date.now()
const afterQueue = await ragTick(8)
console.log(`[rag] tick 3 after AQI trigger: pending=${afterQueue.pending} embedded=${afterQueue.embedded} (${Date.now() - t}ms)`)
if (afterQueue.embedded !== 1) {
  console.error('[rag] FAIL — AQI brief did not embed')
  process.exit(1)
}

// retrieval: the mask question must hit the Delhi brief + mask knowledge
const hits = await ragRetrieve('What mask should I wear outside today?')
console.log('[rag] hits for "What mask should I wear outside today?":')
for (const h of hits) console.log(`   (${h.kind}, score ${h.score}) ${h.title}: ${h.body.slice(0, 80)}...`)
const brief = hits.find((h) => h.kind === 'aqi-brief' && h.body.includes('338'))
const mask = hits.find((h) => h.body.toLowerCase().includes('n95') || h.body.toLowerCase().includes('mask'))
if (!brief || !mask) {
  console.error('[rag] FAIL — expected the Delhi brief AND a mask-related chunk')
  process.exit(1)
}

// knowledge dedupe: re-queueing the exact same text changes nothing
const sameText = 'CPCB National AQI runs 0-500: 0-50 Good, 51-100 Satisfactory, 101-200 Moderately polluted, 201-300 Poor, 301-400 Very Poor, 401-500 Severe. Above 300 everyone may feel effects; above 400 affects healthy people with serious health impacts.'
const first = await queueEmbed('knowledge', 'dedupe-probe', 'probe', sameText)
const t4 = Date.now()
await ragTick(8)
const dup = await queueEmbed('knowledge', 'dedupe-probe', 'probe', sameText)
console.log(`[rag] dedupe probe: first=${first} (embeds), second=${dup} (must be false) (${Date.now() - t4}ms)`)
if (dup) {
  console.error('[rag] FAIL — identical body re-queued')
  process.exit(1)
}

console.log('[rag] INTEGRATION: ALL GREEN (table, queue, hash dedupe, embed, retrieve)')
process.exit(0)
