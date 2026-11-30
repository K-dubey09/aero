#!/usr/bin/env node
/**
 * Captures the REAL AERO Telegram pipeline output for the README visual:
 * the built standalone server runs locally with a DUMMY bot token +
 * TELEGRAM_DRY_RUN=1 + a local file DB, so the full pipeline (chat state,
 * settings store, NLP tool bridge, live air snapshot, NLP engine) executes
 * for real while sends are logged, never sent. The dry-run log lines are
 * parsed back into the conversation and printed as JSON.
 *
 *   node scripts/capture-telegram-live.mjs
 */
import { spawn } from 'node:child_process'
import { readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const PORT = 3233
const BASE = `http://127.0.0.1:${PORT}`
const SECRET = 'local-capture-secret'
const CHAT_ID = 770042
const LOG = `${tmpdir()}/tg-server.log`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      if (res.status !== 502 && res.status !== 503) return true
    } catch { /* not up */ }
    await sleep(700)
  }
  console.error('server never became ready')
  process.exit(1)
}

function lastDryRunReply() {
  try {
    const log = readFileSync(LOG, 'utf8')
    const lines = log.split('\n').filter((l) => l.startsWith(`[telegram:dry-run] → chat ${CHAT_ID}: `))
    if (!lines.length) return null
    const last = lines[lines.length - 1]
    return last.slice(last.indexOf(': ', last.indexOf('chat') + 4) + 2).replace(/ \| /g, '\n').trim()
  } catch {
    return null
  }
}

async function send(text) {
  const before = readFileSync(LOG, 'utf8').split('\n').length
  const res = await fetch(`${BASE}/api/telegram/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    body: JSON.stringify({ update_id: Date.now() % 100000000, message: { chat: { id: CHAT_ID, first_name: 'Karan' }, text } }),
  })
  const json = await res.json()
  // wait for the dry-run log line to land (max 30 s)
  for (let i = 0; i < 100; i++) {
    if (readFileSync(LOG, 'utf8').split('\n').length > before) break
    await sleep(300)
  }
  await sleep(400)
  const reply = lastDryRunReply()
  if (!reply) console.error('NO DRY-RUN LOG for', JSON.stringify(text), '— webhook:', JSON.stringify(json).slice(0, 200))
  return reply ?? '(no reply captured)'
}

const server = spawn('node', ['.next/standalone/server.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOSTNAME: '127.0.0.1',
    TURSO_DATABASE_URL: 'file:/home/z/my-project/work/H2S-air-mitra-2026/db/custom.db',
    NODE_ENV: 'production',
    AUTH_SECRET: 'capture-auth-secret-0123456789abcdef0123456789abcdef',
    CRON_SECRET: '',
    TELEGRAM_BOT_TOKEN: '000000:dry-run-capture-token',
    TELEGRAM_DRY_RUN: '1',
    TELEGRAM_WEBHOOK_SECRET: SECRET,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (d) => appendFileSync(LOG, String(d)))
server.stderr.on('data', (d) => appendFileSync(LOG, String(d)))
writeFileSync(LOG, '')

try {
  await waitFor(`${BASE}/api/telegram/webhook`)
  await sleep(1200)

  // warm the air cache through the app's own API (same trick as the e2e)
  const seedRes = await fetch(`${BASE}/api/air-quality?city=ghaziabad&refresh=hard`, { headers: { Origin: BASE } }).catch(() => null)
  if (seedRes) {
    const j = await seedRes.json().catch(() => null)
    console.log('seed status:', seedRes.status, 'aqi:', j?.aqi)
  }

  const script = [
    '/start',
    '/location Raj Nagar Extension, Ghaziabad',
    '/alerts on',
    'aqi abhi kaisa hai',
    'set my alert limit to 150',
    '/settings',
    '/mode nlp',
    'which engine is answering me?',
    'will rain help clear the air?',
    'compare Delhi and Mumbai',
    '/mode auto',
    '/reset',
  ]
  const captured = []
  for (const t of script) {
    const reply = await Promise.race([send(t), sleep(40_000).then(() => '(timeout)')])
    captured.push({ q: t, a: reply })
    console.log(`=== ${t}\n${reply}\n`)
  }
  console.log('CAPTURED_JSON')
  console.log(JSON.stringify(captured, null, 1))
  console.log('CAPTURE DONE')
} finally {
  server.kill()
  await sleep(300)
  process.exit(0)
}
