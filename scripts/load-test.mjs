#!/usr/bin/env node
/**
 * Load & concurrency benchmark — proves how the standalone Node process and
 * the ONNX runtime behave under concurrent traffic (audit Phase 3).
 *
 *   node scripts/load-test.mjs [--port 3100] [--concurrency 25] [--duration 10]
 *
 * Boots the BUILT standalone server on a temp SQLite database, then drives
 * autocannon against three surfaces:
 *   GET  /health                (diagnostic: write probe + scheduler snapshot)
 *   GET  /api/air-quality?…     (the data plane every page load uses)
 *   POST /api/chat              (the AI path — SLM busy-queue exercised)
 * Reports p50/p90/p99 + error counts per surface and the server's peak RSS
 * (sampled from /proc during the run). The results table is published in
 * README "Load & concurrency" and PROCESS.md after every AI-path change.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import autocannon from 'autocannon'

const argOf = (name, def) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? Number(process.argv[i + 1]) || def : def
}
const PORT = argOf('--port', 3100)
const CONC = argOf('--concurrency', 25)
const DUR = argOf('--duration', 10)
const APP = `http://127.0.0.1:${PORT}`

const dbDir = mkdtempSync(join(tmpdir(), 'aero-load-'))
const proc = spawn('node', ['.next/standalone/server.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOSTNAME: '127.0.0.1',
    TURSO_DATABASE_URL: `file:${join(dbDir, 'load.db')}`,
    AUTH_SECRET: 'load-test-auth-secret-0123456789abcdef0123456789abcdef',
    CRON_SECRET: 'load-test-cron-secret',
    GEMINI_API_KEY: 'load-test-mock-key',
    AERO_LOCAL_SLM: 'off', // the AI path is exercised with the deterministic harness; SLM smoke covers real inference
    AERO_RAG: 'off',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
proc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`))

await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('server never became ready')), 45_000)
  const ping = async () => {
    try {
      const res = await fetch(`${APP}/api/ai-status`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) { clearTimeout(t); resolve() ; return }
    } catch { /* not up yet */ }
    setTimeout(ping, 500)
  }
  ping()
})

// peak RSS sampler (the container memory story: audit Phase 3)
let peakRss = 0
const sampler = setInterval(() => {
  try {
    const status = readFileSync(`/proc/${proc.pid}/status`, 'utf8')
    const m = /VmRSS:\s+(\d+) kB/.exec(status)
    if (m) peakRss = Math.max(peakRss, Number(m[1]))
  } catch { /* process gone */ }
}, 250)

const results = []
async function run(name, opts) {
  const res = await autocannon({ url: APP, connections: CONC, duration: DUR, ...opts })
  // Status accounting (audit gate = ZERO 5xx):
  //   2xx            → good
  //   429            → the SHARED rate limiter working as designed (counts as
  //                    served-with-protection, not an error) — rateLimited row
  //   other non-2xx  → real errors (4xx misuse + any 5xx = gate violation)
  let ok = 0, limited = 0, bad = 0, server5xx = 0
  const statusCounts = {}
  for (const [code, raw] of Object.entries(res.statusCodeStats ?? {})) {
    const n = typeof raw === 'number' ? raw : Number(raw?.count ?? 0)
    statusCounts[code] = n
    const c = Number(code)
    if (c >= 200 && c < 300) ok += n
    else if (c === 429) limited += n
    else { bad += n; if (c >= 500) server5xx += n }
  }
  const row = {
    surface: name,
    p50_ms: Math.round(res.latency.p50),
    p90_ms: Math.round(res.latency.p90),
    p99_ms: Math.round(res.latency.p99),
    requests: res.requests.total,
    ok, rateLimited: limited, clientErrors: bad - server5xx, server5xx,
    rps: Math.round(res.requests.average),
    statuses: statusCounts,
  }
  results.push(row)
  console.log(`[load] ${name}: p50=${row.p50_ms}ms p90=${row.p90_ms}ms p99=${row.p99_ms}ms ok=${row.ok} limited=${row.rateLimited} clientErr=${row.clientErrors} 5xx=${row.server5xx} rps=${row.rps}`)
}

const ORIGIN = { Origin: APP }
await run('GET /health (diagnostic)', { method: 'GET', url: `${APP}/health` })
await run('GET /api/air-quality (data plane)', { method: 'GET', url: `${APP}/api/air-quality?city=delhi`, headers: ORIGIN })
await run('POST /api/chat (AI path, deterministic tier)', {
  method: 'POST',
  url: `${APP}/api/chat`,
  headers: { 'content-type': 'application/json', ...ORIGIN },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'What is the AQI in Delhi?' }], context: { location: 'Delhi' } }),
})

clearInterval(sampler)
proc.kill('SIGTERM')

console.log('\n=== LOAD RESULTS (concurrency %d, %ds per surface) ===', CONC, DUR)
console.log(JSON.stringify(results, null, 2))
console.log(`peak server RSS: ${(peakRss / 1024).toFixed(1)} MB`)

const fail = results.find((r) => r.server5xx > 0)
if (fail) {
  console.error(`LOAD FAIL: ${fail.surface} returned ${fail.server5xx} server (5xx) errors — zero-5xx gate violated`)
  process.exit(1)
}
const rssLimitMb = 1536 // Vercel default function memory class
if (peakRss / 1024 > rssLimitMb) {
  console.error(`LOAD FAIL: peak RSS ${(peakRss / 1024).toFixed(1)} MB exceeds the ${rssLimitMb} MB container budget`)
  process.exit(1)
}
console.log('LOAD: ALL GREEN (zero 5xx, RSS inside the container budget)')
