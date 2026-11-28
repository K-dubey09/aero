#!/usr/bin/env node
/**
 * SLM + embedder smoke test — proves the runtime-download path works end to
 * end BEFORE any commit ships: models are fetched from the HF CDN into /tmp,
 * embedded, and used to generate one grounded answer with real numbers for
 * TTFT (first visible token) and throughput (tokens/sec). No repo-bundled
 * weights — exactly how the Vercel deployment loads them.
 *
 * Usage: npm run smoke:slm   (set AERO_SLM_DTYPE to try other quantisations)
 */
import { embedLocal, generateLocal, localAiStatus, buildGroundedMessages, validateLocalAnswer, SLM_MODEL_ID, EMBED_MODEL_ID, MODEL_CACHE_DIR } from '../src/lib/local-ai.ts'

const t0 = Date.now()
console.log(`[smoke] models: slm=${SLM_MODEL_ID} embedder=${EMBED_MODEL_ID} cache=${MODEL_CACHE_DIR}`)

console.log('[smoke] embedding 3 sentences (batched)...')
const eT = Date.now()
const { RAG_QUERY_PREFIX } = await import('../src/lib/rag-core.ts')
const vecs = await embedLocal([
  'Delhi right now: AQI 338 · Very Poor · Avoid outdoor exertion; wear N95 masks outside and keep sensitive family members indoors. · dominant pollutant PM2.5',
  'What mask should I wear today?',
  'The sun rises in the east and sets in the west',
])
console.log(`[smoke] embedder ready + embedded in ${Date.now() - eT}ms, dims=[${vecs.map((v) => v.length).join(', ')}]`)
// the REAL retrieval probe: a user question (with BGE s2p prefix) vs the
// AQI brief and an irrelevant sentence — the brief must win clearly
const [q] = await embedLocal([RAG_QUERY_PREFIX + 'What mask should I wear today?'])
const briefSim = q.reduce((s, v, i) => s + v * vecs[0][i], 0)
const sunSim = q.reduce((s, v, i) => s + v * vecs[2][i], 0)
console.log(`[smoke] retrieval probe: brief=${briefSim.toFixed(3)} vs irrelevant=${sunSim.toFixed(3)} — brief must be higher (got ${briefSim > sunSim ? 'OK ✓' : 'FAIL ✗'})`)

const messages = buildGroundedMessages({
  question: 'Should I go for a run outside right now?',
  facts: [
    'Location: Raisina Hill · Delhi',
    'Current AQI (CPCB): 338 — category "Very Poor"',
    'Dominant pollutant: PM2.5',
    'Next-hours trend: improving (-18%)',
    'Cleanest 3-hour window ahead: 13:00-16:00',
  ],
  knowledge: [
    {
      title: 'Mask guidance',
      body: 'AQI 201-300: wear a certified N95 outdoors for longer than 15 minutes. AQI 301+: N95 for everyone outdoors; keep indoor windows closed.',
      kind: 'knowledge',
    },
  ],
  history: [],
  lang: 'en',
  surface: 'web',
})

console.log('[smoke] generating grounded answer (first call includes the CDN download)...')
const gen = await generateLocal(messages, { deadlineMs: 120_000 })
console.log(`[smoke] load+gen wall: ${Date.now() - t0}ms`)
console.log(
  `[smoke] gen: ${gen.genMs}ms (ttft ${gen.ttftMs}ms, ${gen.tokens} tokens, ` +
    `${(gen.tokens / Math.max(1, gen.genMs / 1000)).toFixed(1)} tok/s, queued ${gen.queuedMs}ms)`,
)
console.log(`[smoke] raw: ${JSON.stringify(gen.text.slice(0, 220))}`)
const valid = validateLocalAnswer(gen.text)
console.log(`[smoke] validated: ${valid ? JSON.stringify(valid) : 'REJECTED'}`)
console.log(`[smoke] status: ${JSON.stringify(localAiStatus())}`)

const t2 = Date.now()
const gen2 = await generateLocal(messages, { deadlineMs: 30_000 })
console.log(
  `[smoke] warm call: ${gen2.genMs}ms (ttft ${gen2.ttftMs}ms, ${gen2.tokens} tokens, ` +
    `${(gen2.tokens / Math.max(1, gen2.genMs / 1000)).toFixed(1)} tok/s) — wall ${Date.now() - t2}ms`,
)

// the REAL tier entry point: harness + RAG + SLM + verification + skeleton floor
console.log('[smoke] localBrainTurn (full tier, as the chat/bot call it)...')
const { localBrainTurn } = await import('../src/lib/local-brain.ts')
const turn = await localBrainTurn({
  question: 'Should I go for a run outside right now?',
  history: [],
  facts: [
    'Location: Raisina Hill · Delhi',
    'Current AQI (CPCB): 338 — category "Very Poor"',
    'Dominant pollutant: PM2.5',
    'Next-hours trend: improving (-18%)',
    'Cleanest 3-hour window ahead: 13:00-16:00',
  ],
  surface: 'web',
  budgetMs: 40_000,
})
console.log(`[smoke] tier answer (usedSlm=${turn?.usedSlm}): ${JSON.stringify(turn?.text)}`)
console.log(`[smoke] tier meta: model=${turn?.model} tool=${turn?.toolUsed} rag=${turn?.ragCount} tokens=${turn?.tokens}`)
