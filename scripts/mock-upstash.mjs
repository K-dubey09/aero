#!/usr/bin/env node
/**
 * Mock Upstash Redis REST server — a local, dependency-free stand-in for the
 * L2 cache tier (v4.9).
 *
 * WHY: the data plane's Redis behaviour (pre-calculated snapshots shared
 * across instances, TTL expiry, fail-soft degradation) must be verifiable on
 * any laptop without a real Upstash database. Point the app at this server
 * and every tier transition becomes observable:
 *
 *   UPSTASH_REDIS_REST_URL=http://127.0.0.1:9375 \
 *   UPSTASH_REDIS_REST_TOKEN=local \
 *   PORT=3000 node .next/standalone/server.js
 *
 * Implements the command surface the app uses — GET / SET(EX) / DEL / PING /
 * INCR / EXPIRE — over POST /pipeline (the exact endpoint src/lib/redis.ts
 * calls), plus three TEST HOOKS:
 *   GET /__flush  → wipe every key (simulates "redis vanished")
 *   GET /__dump   → JSON of all keys (+ remaining TTLs) for assertions
 *   GET /__stats  → command counters
 *
 * Not used by CI — CI mocks fetch at the unit level. This is the manual /
 * ops verification harness (see RESTART_CONTEXT.md → "verify the data plane").
 */

import http from 'http'

const PORT = Number(process.env.MOCK_UPSTASH_PORT || 9375)
const store = new Map() // key → { value, expiresAt: number|null }
const stats = { pipelineCalls: 0, commands: 0 }

function alive(entry) {
  return entry && (entry.expiresAt === null || entry.expiresAt > Date.now())
}

function runCommand(cmd) {
  const [op, ...args] = cmd.map((c) => (typeof c === 'string' ? c : String(c)))
  stats.commands++
  const key = args[0]
  switch (op.toUpperCase()) {
    case 'GET': {
      const e = store.get(key)
      return { result: alive(e) ? e.value : null }
    }
    case 'SET': {
      const value = args[1] ?? ''
      let expiresAt = null
      if ((args[2] ?? '').toUpperCase() === 'EX') {
        expiresAt = Date.now() + Number(args[3] || 0) * 1000
      }
      store.set(key, { value, expiresAt })
      return { result: 'OK' }
    }
    case 'DEL': {
      let deleted = 0
      for (const k of args) if (store.delete(k)) deleted++
      return { result: deleted }
    }
    case 'PING':
      return { result: 'PONG' }
    case 'INCR': {
      const e = store.get(key)
      const n = alive(e) ? Number(e.value) + 1 : 1
      store.set(key, { value: String(n), expiresAt: e && alive(e) ? e.expiresAt : null })
      return { result: n }
    }
    case 'EXPIRE': {
      const e = store.get(key)
      if (!alive(e)) return { result: 0 }
      e.expiresAt = Date.now() + Number(args[1] || 0) * 1000
      return { result: 1 }
    }
    case 'TTL': {
      const e = store.get(key)
      if (!alive(e)) return { result: -2 }
      if (e.expiresAt === null) return { result: -1 }
      return { result: Math.ceil((e.expiresAt - Date.now()) / 1000) }
    }
    default:
      return { error: `ERR unknown command '${op}'` }
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
  const json = (body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  // test hooks — no auth by design (local-only tool, never deploy this)
  if (url.pathname === '/__flush') {
    store.clear()
    return json({ flushed: true, keys: 0 })
  }
  if (url.pathname === '/__dump') {
    const keys = {}
    for (const [k, e] of store) {
      if (!alive(e)) continue
      keys[k] = { value: e.value, ttlSec: e.expiresAt === null ? -1 : Math.ceil((e.expiresAt - Date.now()) / 1000) }
    }
    return json(keys)
  }
  if (url.pathname === '/__stats') return json({ ...stats, keys: [...store.keys()].filter((k) => alive(store.get(k))).length })

  if (url.pathname === '/pipeline' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      stats.pipelineCalls++
      try {
        const commands = JSON.parse(body || '[]')
        if (!Array.isArray(commands)) return json([{ error: 'ERR expected a command array' }])
        return json(commands.map(runCommand))
      } catch (e) {
        return json([{ error: `ERR ${e.message}` }])
      }
    })
    return
  }

  json({ error: 'ERR unknown route — this mock only serves POST /pipeline and the /__* hooks' }, 404)
})

server.listen(PORT, () => {
  console.log(`[mock-upstash] listening on http://127.0.0.1:${PORT} (POST /pipeline · /__flush · /__dump · /__stats)`)
})
