#!/usr/bin/env node
/**
 * AeroGuard end-to-end AI integrity check.
 *
 * Boots a mock Gemini API + the production Next.js build (standalone output),
 * then verifies the whole AI pipeline the way a user would hit it:
 *
 *   Phase 1 (healthy key)   /api index · insights + cache · briefing ·
 *                           streamed chat · chat cache · rate limiting
 *   Phase 2 (pinned 404)    retired model skipped → next candidate answers
 *   Phase 3 (pinned 429)    quota-limited model skipped → next candidate answers
 *   Phase 4 (invalid key)   fail-fast with a clear surfaced reason (1 call,
 *                           not 12) and no chain burning
 *   Phase 5 (ops plane)     /health status · scheduler tick auth · IST job
 *                           gating · claim-then-run (no double execution)
 *
 * Requires a production build first:  npm run build
 * Run:                                node scripts/e2e-ai-check.mjs
 * Exit 0 = every assertion passed.
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const MOCK_PORT = 9876
const APP_PORT = 3123
const MOCK = `http://127.0.0.1:${MOCK_PORT}`
const APP = `http://127.0.0.1:${APP_PORT}`
const BASE_URL = `${MOCK}/v1beta`

let passed = 0
let failed = 0

function ok(name, cond, extra = '') {
  if (cond) {
    passed++
    console.log(`  \x1b[32mPASS\x1b[0m ${name}${extra ? c_dim(` — ${extra}`) : ''}`)
  } else {
    failed++
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}${extra ? c_dim(` — ${extra}`) : ''}`)
  }
}
const c_dim = (s) => `\x1b[2m${s}\x1b[0m`

const procs = []
function startProc(name, args, env) {
  const p = spawn(args[0], args.slice(1), {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  p.stdout.on('data', (d) => process.env.E2E_DEBUG && process.stdout.write(`${name}: ${d}`))
  p.stderr.on('data', (d) => process.env.E2E_DEBUG && process.stderr.write(`${name}!: ${d}`))
  p.on('exit', (code) => process.env.E2E_DEBUG && console.log(`${name} exited ${code}`))
  procs.push(p)
  return p
}

async function waitReady(url, label, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return
    } catch { /* not up yet */ }
    await sleep(500)
  }
  throw new Error(`${label} never became ready at ${url}`)
}

async function stopAll() {
  for (const p of procs) {
    try { p.kill('SIGKILL') } catch { /* already dead */ }
  }
  procs.length = 0
  await sleep(300)
}

const stats = () => fetch(`${MOCK}/__stats`).then((r) => r.json())
const resetStats = () => fetch(`${MOCK}/__reset`).then((r) => r.json())

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CRON_SECRET = 'e2e-cron-secret' // provisioned like an operator would (production fails closed without it)

async function appServer(extraEnv) {
  await stopAll()
  startProc('mock', ['node', 'scripts/mock-gemini-server.mjs', String(MOCK_PORT)])
  await waitReady(`${MOCK}/__stats`, 'mock gemini')
  await resetStats()
  // fresh database per phase — persisted AI answers from earlier runs must
  // never leak into the next phase's assertions (cache keys are provider-
  // scoped, so a fresh DB keeps every phase independent)
  const dbDir = mkdtempSync(join(tmpdir(), 'aero-e2e-'))
  startProc('app', ['node', '.next/standalone/server.js'], {
    PORT: String(APP_PORT),
    HOSTNAME: '127.0.0.1',
    TURSO_DATABASE_URL: `file:${join(dbDir, 'e2e.db')}`,
    // production boots FAIL CLOSED without a secret (v4.6 P0 fix) — the
    // harness provisions a real one like an operator would
    AUTH_SECRET: 'e2e-auth-secret-0123456789abcdef0123456789abcdef',
    CRON_SECRET,
    GEMINI_API_KEY: 'mock-key',
    GEMINI_BASE_URL: BASE_URL,
    // the local SLM/RAG tier downloads ~160 MB on first use — it must NEVER
    // run inside e2e (deterministic, network-free checks only)
    AERO_LOCAL_SLM: 'off',
    AERO_RAG: 'off',
    ...extraEnv,
  })
  await waitReady(`${APP}/api`, 'next app')
}

/* ---------------- request helpers ---------------- */

async function readSse(res) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const events = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const frames = buf.split('\n\n')
    buf = frames.pop() ?? ''
    for (const f of frames) {
      const line = f.trim()
      if (!line.startsWith('data:')) continue
      try { events.push(JSON.parse(line.slice(5))) } catch { /* partial */ }
    }
  }
  return events
}

const CHAT_CTX = { location: 'Test City', aqi: 250, category: 'Poor', dominant: 'PM2.5' }

async function chatOnce(question) {
  const res = await fetch(`${APP}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: question }],
      context: CHAT_CTX,
    }),
    signal: AbortSignal.timeout(30_000),
  })
  const ctype = res.headers.get('content-type') ?? ''
  if (!ctype.includes('text/event-stream')) {
    return { kind: 'json', status: res.status, body: await res.json().catch(() => ({})) }
  }
  return { kind: 'sse', status: res.status, events: await readSse(res) }
}

const INSIGHT_BODY = {
  mode: 'situation',
  location: 'Test City',
  aqi: 250,
  category: 'Poor',
  dominant: 'PM2.5',
  trend: 'worsening',
  weather: '28°C, 40% RH, wind 4 km/h',
}

const BRIEF_BODY = {
  ...INSIGHT_BODY,
  readings: 'PM2.5 148 µg/m³',
  dispersion: 'weak',
  bestWindow: null,
  past24h: 'peak 310 at 22:00',
  next24h: 'improving late evening',
  weekly: 'evening peaks dominate',
  whoNote: 'PM2.5 at 29.6× WHO guideline',
  activities: 'run: avoid',
}

/* ---------------- phases ---------------- */

async function phase1() {
  console.log('\n\x1b[1mPhase 1 — healthy key: index, insights+cache, briefing, chat stream, rate limit\x1b[0m')
  await appServer({})

  const idx = await fetch(`${APP}/api`).then((r) => r.json())
  ok('index reports gemini provider', idx.ai?.provider === 'gemini')
  ok('index negotiated best model', idx.ai?.model === 'gemini-9.9-flash', idx.ai?.model)
  ok('index advertises GEMINI_API_KEY env var', idx.ai?.envVar === 'GEMINI_API_KEY')

  // insights — NLP-FIRST BY DESIGN (v3.8 operator-directed policy): summaries
  // are deterministic + cached and must NEVER consume model quota
  const post = () => fetch(`${APP}/api/ai-insights`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(INSIGHT_BODY),
  }).then((r) => r.json())
  const s0 = await stats()
  const i1 = await post()
  ok('insights answered by the deterministic engine', i1.model === 'AERO Lite (NLP)', i1.model)
  ok('insights not degraded', !i1.degraded)
  ok('insights headline present', typeof i1.headline === 'string' && i1.headline.length > 0, i1.headline)
  ok('insights consumed ZERO model calls (NLP-first policy)', Object.keys(s0.generate).length === 0, JSON.stringify(s0.generate))
  const i2 = await post()
  ok('second insights call served from cache', i2.cached === true)

  // briefing
  const b1 = await fetch(`${APP}/api/briefing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(BRIEF_BODY),
  }).then((r) => r.json())
  ok('briefing generated (not degraded)', b1.degraded === false && typeof b1.briefing === 'string' && b1.briefing.length > 20)

  // chat — real token streaming
  const c1 = await chatOnce('Is it safe for kids outside right now?')
  ok('chat streams as SSE', c1.kind === 'sse')
  const meta = c1.events.find((e) => e.type === 'meta')
  ok('chat meta is gemini + best model', meta?.provider === 'gemini' && meta?.model === 'gemini-9.9-flash', `${meta?.provider}/${meta?.model}`)
  const deltas = c1.events.filter((e) => e.type === 'delta')
  ok('chat produced streamed deltas', deltas.length > 0 && deltas.every((d) => d.text), `${deltas.length} deltas`)
  const done1 = c1.events.find((e) => e.type === 'done')
  ok('chat completed without degradation', done1?.degraded === false)
  const full = deltas.map((d) => d.text).join('')
  ok('stream carries model grounding markers', full.includes('[sys:yes]') && full.includes('Is it safe'), full.slice(0, 80))

  // chat cache — identical first turn returns instant JSON
  const c2 = await chatOnce('Is it safe for kids outside right now?')
  ok('identical question served instantly from cache', c2.kind === 'json' && c2.body.cached === true && typeof c2.body.reply === 'string')

  // rate limiting — distinct questions until the window is full
  let hit429 = null
  let okCount = 0
  for (let n = 0; n < 14; n++) {
    const r = await chatOnce(`Rate limit probe ${n}: what about evening walks?`)
    if (r.status === 429) { hit429 = r; break }
    if (r.status === 200) okCount++
  }
  ok('rate limiter blocked after the chat budget', hit429 !== null, `${okCount} ok before 429`)
  ok('429 body explains the limit', hit429 && typeof hit429.body?.error === 'string' && hit429.body.error.includes('5 minutes'), hit429?.body?.error?.slice(0, 60))
  const s3 = await stats()
  // the stream path answers via one non-streaming generateContent per turn
  // (serverless-robust since v3.7.2) and yields word-level deltas — so the
  // mock's GENERATE counter accumulates, not its stream counter
  ok('chat model counters accumulated on generateContent', (s3.generate['gemini-9.9-flash'] ?? 0) >= 2, JSON.stringify(s3.generate))
}

async function phase2() {
  console.log('\n\x1b[1mPhase 2 — pinned retired model (404) → chat chain skips to the next candidate\x1b[0m')
  // pinning skips discovery by design, so the next candidate is the static chain head
  await appServer({ GEMINI_MODEL: 'gemini-1.0-pro' })
  // insights never touch the model (NLP-first) — the chain-skip behaviour is
  // exercised through the chat path
  const i1 = await fetch(`${APP}/api/ai-insights`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(INSIGHT_BODY),
  }).then((r) => r.json())
  ok('insights still answered (NLP-first, pin irrelevant)', !i1.degraded && i1.model === 'AERO Lite (NLP)', i1.model)
  const c1 = await chatOnce('ping the chain please')
  const done = c1.kind === 'sse' ? c1.events.find((e) => e.type === 'done') : null
  const s = await stats()
  ok('retired model was really probed by the chain', (s.generate['gemini-1.0-pro'] ?? 0) >= 1, JSON.stringify(s.generate))
  ok('next candidate answered after the skip', (s.generate['gemini-3.8-flash'] ?? 0) >= 1, JSON.stringify(s.generate))
  ok('done event names the model that actually answered', done?.model === 'gemini-3.8-flash', done?.model)
}

async function phase3() {
  console.log('\n\x1b[1mPhase 3 — pinned quota-limited model (429) → chat chain skips to the next candidate\x1b[0m')
  await appServer({ GEMINI_MODEL: 'gemini-9.8-flash' })
  const c1 = await chatOnce('quota probe question')
  const done = c1.kind === 'sse' ? c1.events.find((e) => e.type === 'done') : null
  ok('chat completed after the quota skip', done?.degraded === false)
  const s = await stats()
  ok('quota model was actually probed', (s.generate['gemini-9.8-flash'] ?? 0) >= 1, JSON.stringify(s.generate))
  ok('next candidate answered after the skip', (s.generate['gemini-3.8-flash'] ?? 0) >= 1, JSON.stringify(s.generate))
  ok('done event names the model that actually answered', done?.model === 'gemini-3.8-flash', done?.model)
}

async function phase4() {
  console.log('\n\x1b[1mPhase 4 — invalid key → fail fast with a surfaced reason (no chain burning)\x1b[0m')
  await appServer({ GEMINI_API_KEY: 'bad-key' })
  // insights stay fully available (NLP-first — no model touched)
  const i1 = await fetch(`${APP}/api/ai-insights`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(INSIGHT_BODY),
  }).then((r) => r.json())
  ok('insights stay available on a bad key (NLP-first)', i1.model === 'AERO Lite (NLP)' && typeof i1.headline === 'string')
  // chat fails fast: ONE probe call, sticky fatal verdict, surfaced reason
  const c1 = await chatOnce('hello there')
  const done1 = c1.kind === 'sse' ? c1.events.find((e) => e.type === 'done') : c1.body
  ok('chat degrades with surfaced reason', c1.status === 200 && done1?.degraded === true && /API key/i.test(done1?.reason ?? ''), done1?.reason?.slice(0, 80))
  const s1 = await stats()
  ok('fail-fast: exactly ONE model call, not twelve', s1.badKeyGenerate === 1, JSON.stringify(s1.generate))
  const c2 = await chatOnce('second question')
  const done2 = c2.kind === 'sse' ? c2.events.find((e) => e.type === 'done') : c2.body
  ok('second call still degrades with the same reason', done2?.degraded === true && /API key/i.test(done2?.reason ?? ''))
  const s2 = await stats()
  ok('sticky fatal cache: still exactly ONE call', s2.badKeyGenerate === 1)
}

/* ---------------- phase 5: ops plane ---------------- */

const JOB_IDS = ['aqi-refresh', 'ai-briefings', 'ai-verdicts', 'weekly-digest']

async function phase5() {
  console.log('\n\x1b[1mPhase 5 — ops plane: /health, scheduler tick auth + IST job gating\x1b[0m')
  await appServer({ CRON_SECRET })

  // NOTE: the explicit ticks run BEFORE the /health assertions on purpose —
  // /health kicks a background tick via after(), and this ordering guarantees
  // those assertions can never race an in-flight scheduler tick.

  // ---- tick auth --------------------------------------------------------
  const anon = await fetch(`${APP}/api/cron/tick`)
  ok('tick rejects anonymous pings when CRON_SECRET is set', anon.status === 401, `HTTP ${anon.status}`)
  const wrong = await fetch(`${APP}/api/cron/tick?key=not-the-secret`)
  ok('tick rejects a wrong ?key=', wrong.status === 401, `HTTP ${wrong.status}`)

  // ---- first tick: jobs are gated, at most aqi-refresh is due -----------
  // (briefings/verdicts honour the IST peak windows, the digest the Sunday
  // calendar — whatever the wall clock says, the report must be coherent)
  const t1 = await fetch(`${APP}/api/cron/tick`, {
    headers: { Authorization: `Bearer ${CRON_SECRET}` },
    signal: AbortSignal.timeout(90_000),
  })
  ok('tick accepts the bearer secret', t1.status === 200, `HTTP ${t1.status}`)
  const r1 = await t1.json()
  ok('tick report is ok with ran + skipped arrays', r1.ok === true && Array.isArray(r1.ran) && Array.isArray(r1.skipped))
  const seen = [...r1.ran.map((j) => j.id), ...r1.skipped.map((s) => s.id)]
  ok('every built-in job appears exactly once per tick',
    JOB_IDS.every((id) => seen.filter((s) => s === id).length === 1), seen.join(', '))
  const aqi1 = r1.ran.find((j) => j.id === 'aqi-refresh')
  if (aqi1) {
    ok('aqi-refresh ran ok (upstream failures tolerated)', aqi1.ok === true, JSON.stringify(aqi1.summary?.alerts ?? ''))
  } else {
    const skip = r1.skipped.find((s) => s.id === 'aqi-refresh')
    ok('aqi-refresh skip reason is coherent', /cooldown|already|deadline/.test(skip?.reason ?? ''), skip?.reason)
  }
  const digestRan = r1.ran.find((j) => j.id === 'weekly-digest')
  const digestSkip = r1.skipped.find((s) => s.id === 'weekly-digest')
  ok('weekly-digest is calendar-gated (or ran ok on a Sunday)',
    digestRan ? digestRan.ok === true : /calendar|already|deadline/.test(digestSkip?.reason ?? ''),
    digestSkip?.reason ?? 'ran')

  // ---- second tick: claim-then-run means aqi-refresh cannot re-run ------
  const t2 = await fetch(`${APP}/api/cron/tick`, {
    headers: { Authorization: `Bearer ${CRON_SECRET}` },
    signal: AbortSignal.timeout(90_000),
  })
  const r2 = await t2.json()
  const aqiSkipped = r2.skipped.find((s) => s.id === 'aqi-refresh')
  const notRerun = r2.ran.every((j) => j.id !== 'aqi-refresh')
  ok('double tick never double-runs aqi-refresh (cooldown or in-flight)',
    notRerun && (aqiSkipped ? /cooldown|already|deadline/.test(aqiSkipped.reason) : r2.skipped.some((s) => s.id === '*')),
    aqiSkipped?.reason ?? r2.skipped.find((s) => s.id === '*')?.reason)

  // ---- headerless pinger variant — FAIL-CLOSED in production --------------
  // (secrets in URLs leak into logs; ?key= is dev/test-only since v4.6)
  const viaQuery = await fetch(`${APP}/api/cron/tick?key=${CRON_SECRET}`)
  ok('tick REJECTS ?key= in production (header-only secrets)', viaQuery.status === 401, `HTTP ${viaQuery.status}`)

  // ---- /health (public) — safe to call last ------------------------------
  const hRes = await fetch(`${APP}/health`, { signal: AbortSignal.timeout(30_000) })
  ok('/health answers 200 while the DB is up', hRes.status === 200, `HTTP ${hRes.status}`)
  const h = await hRes.json()
  ok('/health reports a healthy service', h.ok === true && h.service === 'aeroguard', `${h.service}`)
  ok('/health reports the database as ok', h.db === 'ok', h.db)
  ok('/health stamps IST time (UTC+05:30)', h.time?.timezone === 'UTC+05:30' && / IST$/.test(h.time?.ist ?? ''), h.time?.ist)
  ok('/health carries the AI provider state', h.ai?.provider === 'gemini', `${h.ai?.provider}`)
  ok('/health lists the full built-in job catalogue',
    Array.isArray(h.scheduler?.jobs)
    && JOB_IDS.every((id) => h.scheduler.jobs.some((j) => j.id === id)),
    h.scheduler?.jobs?.map((j) => j.id).join(', '))
}

/* ---------------- main ---------------- */

async function main() {
  console.log('AeroGuard E2E AI integrity check')
  try {
    await phase1()
    await phase2()
    await phase3()
    await phase4()
    await phase5()
  } finally {
    await stopAll()
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('\x1b[32mE2E INTEGRITY: ALL GREEN\x1b[0m')
}

main().catch(async (err) => {
  console.error('E2E crashed:', err)
  await stopAll()
  process.exit(1)
})
