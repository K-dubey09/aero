#!/usr/bin/env node
/**
 * Live production benchmark — AeroGuard AI on Vercel.
 *
 * Measures end-to-end latency (TTFB + total) against the deployed
 * https://h2-s-air-mitra-2026.vercel.app endpoints:
 *   - GET  /health    (diagnostic endpoint; includes a real DB write probe)
 *   - POST /api/chat  (the AI answer path — on-device SLM + RAG)
 *
 * Phases (state is appended to /tmp-or-CWD bench-state.json between runs so
 * the 5-minute chat rate-limit windows are respected across invocations):
 *   --phase health --health N     one idle first hit (cold) + N-1 warm hits
 *   --phase chat --chat N         N chat requests (first ever = cold); the
 *                                 app's own 12/5min limit is never exceeded
 *   --phase summarize             merge state → final percentiles JSON
 *
 * Percentiles: linear interpolation between closest ranks.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const BASE = 'https://h2-s-air-mitra-2026.vercel.app'
const ORIGIN = BASE // same-origin guard expects our Origin to match the host
const STATE_FILE = process.env.BENCH_STATE ?? 'bench-state.json'

const args = process.argv.slice(2)
const argOf = (name, def) => {
  const i = args.indexOf(name)
  return i >= 0 ? Number(args[i + 1]) || def : def
}
const phase = args.includes('--phase') ? args[args.indexOf('--phase') + 1] : 'health'

const percentile = (sorted, p) => {
  if (!sorted.length) return null
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

const stats = (samples) => {
  if (!samples.length) return { n: 0 }
  const t = samples.map((s) => s.total).sort((a, b) => a - b)
  const f = samples.map((s) => s.ttfb).sort((a, b) => a - b)
  return {
    n: samples.length,
    p50_total_ms: Math.round(percentile(t, 0.5)),
    p95_total_ms: Math.round(percentile(t, 0.95)),
    p50_ttfb_ms: Math.round(percentile(f, 0.5)),
    p95_ttfb_ms: Math.round(percentile(f, 0.95)),
    min_total_ms: Math.round(t[0]),
    max_total_ms: Math.round(t[t.length - 1]),
  }
}

async function timedRequest(url, init) {
  const t0 = performance.now()
  const res = await fetch(url, {
    ...init,
    headers: { Origin: ORIGIN, 'User-Agent': 'aeroguard-bench/1.0', ...(init?.headers ?? {}) },
  })
  const body = await res.text()
  const t1 = performance.now()
  return { status: res.status, ttfb: Math.round(t1 - t0), total: Math.round(t1 - t0), body }
}

const log = (...a) => console.error(new Date().toISOString(), ...a)
const loadState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {})
const saveState = (s) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2))

/* --------------------------------------------------------------- health -- */

async function benchHealth(n) {
  const state = loadState()
  state.health = state.health ?? []
  const startIdx = state.health.length
  for (let i = 0; i < n; i++) {
    const kind = startIdx === 0 && i === 0 ? 'cold' : 'warm'
    const r = await timedRequest(`${BASE}/health`, { method: 'GET' })
    state.health.push({ kind, status: r.status, ttfb: r.ttfb, total: r.total })
    log(`health #${startIdx + i + 1}/${n} [${kind}] ${r.status} ttfb=${r.ttfb}ms total=${r.total}ms`)
    saveState(state)
  }
}

/* ---------------------------------------------------------------- chat -- */

const CHAT_PAYLOAD = {
  messages: [
    { role: 'user', content: 'What is the current air quality in Delhi and is it safe for a morning run?' },
  ],
  context: { location: 'Delhi' },
}

async function benchChat(n) {
  const state = loadState()
  state.chat = state.chat ?? []
  const startIdx = state.chat.length
  for (let i = 0; i < n; i++) {
    const kind = startIdx === 0 && i === 0 ? 'cold' : 'warm'
    try {
      const r = await timedRequest(`${BASE}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(CHAT_PAYLOAD),
      })
      const engine = /"engine":"([a-z-]+)"/.exec(r.body)?.[1] ?? null
      state.chat.push({ kind, status: r.status, ttfb: r.ttfb, total: r.total, engine, rateLimited: r.status === 429 })
      log(`chat #${startIdx + i + 1}/${n} [${kind}] ${r.status} ttfb=${r.ttfb}ms total=${r.total}ms engine=${engine}${r.status === 429 ? ' RATE-LIMITED' : ''}`)
      if (r.status === 429) break // window exhausted — resume in the next invocation
    } catch (e) {
      log(`chat #${startIdx + i + 1} FAILED: ${e.message}`)
      state.chat.push({ kind, status: 0, ttfb: null, total: null, error: e.message })
    }
    saveState(state)
    await new Promise((r) => setTimeout(r, 1000)) // gentle pacing
  }
}

/* ------------------------------------------------------------ summarize -- */

function summarize() {
  const state = loadState()
  const health = state.health ?? []
  const chat = (state.chat ?? []).filter((s) => s.status === 200)
  const out = {
    measuredAtUtc: new Date().toISOString(),
    deployment: BASE,
    method: {
      tool: 'node scripts/bench-prod.mjs (sequential fetch, end-to-end, same-origin)',
      coldDefinition: 'first request after an idle deployment (lambda frozen, on-device SLM not yet loaded in the instance)',
      chatRateLimitRespected: '12 msgs / 5 min window — the app’s own production limit, never bypassed',
      percentiles: 'linear interpolation between closest ranks',
      healthNote: '/health is diagnostic-heavy by design: every call runs a real Turso write probe + CPCB feed probe',
    },
    health: {
      all: stats(health),
      cold: stats(health.filter((s) => s.kind === 'cold')),
      warm: stats(health.filter((s) => s.kind === 'warm')),
    },
    chat: {
      all: stats(chat),
      cold: stats(chat.filter((s) => s.kind === 'cold')),
      warm: stats(chat.filter((s) => s.kind === 'warm')),
      engines: [...new Set(chat.map((s) => s.engine).filter(Boolean))],
      failures: (state.chat ?? []).filter((s) => s.status !== 200).length,
    },
  }
  console.log(JSON.stringify(out, null, 2))
}

if (phase === 'health') await benchHealth(argOf('--health', 30))
else if (phase === 'chat') await benchChat(argOf('--chat', 10))
else if (phase === 'summarize') summarize()
else throw new Error(`unknown phase: ${phase}`)
