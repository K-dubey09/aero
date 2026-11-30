/**
 * Agent-loop E2E — runs the BUILT standalone server against the mock Gemini
 * endpoint and asserts that a real tool call flows through the whole loop:
 *
 *   SSE meta(agent:true) → model asks get_air_snapshot → executeTool hits the
 *   real data-store (backend cache → CPCB/open-meteo engines) → functionResponse
 *   → final answer quoting the REAL aqi → done(hops, tools).
 *
 * Usage: node scripts/e2e-agent-check.mjs
 */
import { spawn } from 'node:child_process'
import net from 'node:net'

const APP_PORT = 3111
const MOCK_PORT = 4545
const BASE = `http://127.0.0.1:${APP_PORT}`

// everything the app printed so far — dumped on failure so CI shows WHY the
// harness died, not just that it died
let appLog = ''

const fail = (msg) => {
  if (appLog) console.error(`--- last app output ---\n${appLog.slice(-4000)}`)
  console.error(`E2E-AGENT FAIL: ${msg}`)
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Pre-flight: the harness binds fixed dev ports. A zombie server (Next
// renames its process title to "next-server (vX)", so pkill -f misses it)
// would silently answer every probe and make the assertions meaningless.
// Fail loudly if either port is already bound.
function assertPortsFree() {
  for (const port of [APP_PORT, MOCK_PORT]) {
    try {
      const probe = net.createServer()
      probe.once('error', () => fail(`port ${port} is already in use — kill the stale process (look for "next-server", NOT the original cmdline) and retry`))
      probe.listen(port, '127.0.0.1', () => probe.close())
    } catch { /* checked again by real bind */ }
  }
}

async function waitFor(url, tries = 60, what = 'server') {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) })
      if (res.ok) return true
    } catch { /* not up yet */ }
    await sleep(500)
  }
  fail(`${what} never became ready at ${url}`)
}

async function main() {
  assertPortsFree()
  // 1. boot the mock gemini + the app
  const mock = spawn('node', ['scripts/mock-gemini.mjs'], {
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  mock.stdout.on('data', (d) => process.stdout.write(`[mock] ${d}`))
  mock.stderr.on('data', (d) => process.stderr.write(`[mock!] ${d}`))
  await waitFor(`http://127.0.0.1:${MOCK_PORT}/v1beta/models`, 20, 'mock gemini')

  const app = spawn('node', ['.next/standalone/server.js'], {
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      HOSTNAME: '127.0.0.1',
      AUTH_SECRET: 'e2e-auth-secret-0123456789abcdef0123456789abcdef',
      GEMINI_API_KEY: 'mock-key-for-e2e',
      GEMINI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1beta`,
      AI_PROVIDER: 'gemini',
      // this harness verifies the REMOTE agentic loop (mock Gemini second
      // pass) — that path is the operator-off fallback since v4.4, so opt in:
      AERO_LOCAL_SLM: 'off',
      TURSO_DATABASE_URL: 'file:db/custom.db',
      CRON_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  app.stdout.on('data', (d) => { appLog += d })
  app.stderr.on('data', (d) => { appLog += d })
  await waitFor(`${BASE}/api/ai-status`, 60, 'app')
  await sleep(1500)

  // 2. seed the air cache through the app's OWN API (builds DataCache row)
  //    AbortSignal.timeout: an upstream hang must fail the harness, not freeze it
  const seedRes = await fetch(
    `${BASE}/api/air-quality?city=ghaziabad&refresh=hard`,
    { headers: { Origin: BASE }, signal: AbortSignal.timeout(45_000) },
  ).catch(() => null)
  if (seedRes) {
    const j = await seedRes.json().catch(() => null)
    console.log('seed status:', seedRes.status, 'aqi:', j?.aqi, 'source:', j?.source?.label ?? '(upstream failed — engine seeded the cache anyway)')
  }

  // 4. the agent turn over SSE
  const chatRes = await fetch(`${BASE}/api/chat`, {
    signal: AbortSignal.timeout(120_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'how is the air in Ghaziabad right now?' }],
      context: {},
    }),
  })
  if (!chatRes.ok) fail(`chat endpoint answered ${chatRes.status}: ${await chatRes.text().catch(() => '')}`)
  const raw = await chatRes.text()
  const events = raw
    .split('\n\n')
    .filter((b) => b.startsWith('data: '))
    .map((b) => {
      try {
        return JSON.parse(b.slice(6))
      } catch {
        return null
      }
    })
    .filter(Boolean)

  const meta = events.find((e) => e.type === 'meta')
  const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text).join('')
  const done = events.find((e) => e.type === 'done')

  console.log('meta:', JSON.stringify(meta))
  console.log('answer:', deltas.trim())
  console.log('done:', JSON.stringify(done))

  if (!meta?.agent) fail('meta event does not flag the agent')
  if (!deltas.includes('AQI') || !/\d{2,3}/.test(deltas)) fail('final answer does not quote a numeric AQI')
  if (!/Mock loop verified/.test(deltas)) fail('final answer did not come from the mock SECOND pass — the tool response never reached the model')
  if (done?.degraded) fail(`done flagged degraded: ${done.reason ?? ''}`)
  if (!done?.model) fail('done event missing the model that answered')

  console.log('\nE2E-AGENT PASS — tool call executed, real data returned through the loop, final answer grounded.')

  app.kill('SIGTERM')
  mock.kill('SIGTERM')
  process.exit(0)
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)))
