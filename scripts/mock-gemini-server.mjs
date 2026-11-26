#!/usr/bin/env node
/**
 * Mock Google Generative Language API for local end-to-end tests.
 *
 * Implements the subset of the REST surface AeroGuard uses:
 *   GET  /v1beta/models                              → ListModels
 *   POST /v1beta/models/{m}:generateContent          → text completion
 *   POST /v1beta/models/{m}:streamGenerateContent    → SSE stream
 *   GET  /__stats                                    → call counters (assertions)
 *
 * Model behaviours (used to exercise the app's fallback chain):
 *   gemini-9.9-flash   healthy   — always answers
 *   gemini-9.8-flash   quota     — always 429 RESOURCE_EXHAUSTED
 *   gemini-1.0-pro     retired   — always 404
 *   gemini-tts-mock    non-text  — listed with generateContent but dropped by the ranker
 *   text-embedding-004           — embed-only, dropped at discovery
 *   mock-gemma-3-4b              — non-gemini prefix, dropped by the ranker
 *
 * Key handling:
 *   missing key            → 403 PERMISSION_DENIED
 *   key "bad-key"          → 400 "API key not valid" (fatal-auth path)
 *   any other key          → accepted
 *
 * Usage: node scripts/mock-gemini-server.mjs [port]   (default 9876)
 */

import http from 'node:http'

const PORT = Number(process.argv[2] || 9876)

const stats = {
  listModels: 0,
  generate: {},
  stream: {},
  badKeyGenerate: 0,
  lastGenerateBody: null,
}

function modelCard(name, methods = ['generateContent']) {
  return { name: `models/${name}`, supportedGenerationMethods: methods }
}

function sse(res, payloadChunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const chunk of payloadChunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  res.end()
}

function replyPayload(model, body) {
  const parts = (body?.contents ?? []).flatMap((c) => (c.parts ?? []).map((p) => p.text ?? ''))
  const lastUser = parts.filter(Boolean).pop() ?? 'nothing'
  const hasSystem = Boolean(body?.systemInstruction?.parts?.[0]?.text)

  // real Gemini honours responseMimeType=application/json — insights/briefing
  // JSON flows must receive parseable JSON or the app's extractJson fails
  if (body?.generationConfig?.responseMimeType === 'application/json') {
    const jsonOut = JSON.stringify({
      headline: `${model} verdict`,
      points: [`[sys:${hasSystem ? 'yes' : 'no'}] mock analysis point one`, 'mock analysis point two', 'mock analysis point three'],
      actions: ['mock action one', 'mock action two'],
      watch: 'mock watch item',
    })
    return { candidates: [{ content: { role: 'model', parts: [{ text: jsonOut }] }, finishReason: 'STOP', index: 0 }], modelVersion: model }
  }

  const text =
    `${model} online. [sys:${hasSystem ? 'yes' : 'no'}] [turn:${(body?.contents ?? []).length}] ` +
    `You said: ${String(lastUser).slice(0, 80)}`
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        finishReason: 'STOP',
        index: 0,
      },
    ],
    modelVersion: model,
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const key = req.headers['x-goog-api-key'] ?? url.searchParams.get('key') ?? ''

  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(obj))
  }

  const chunks = []
  req.on('data', (d) => chunks.push(d))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')

    // ---- diagnostics ----
    if (url.pathname === '/__stats') {
      json(200, stats)
      return
    }
    if (url.pathname === '/__reset') {
      stats.listModels = 0
      stats.generate = {}
      stats.stream = {}
      stats.badKeyGenerate = 0
      stats.lastGenerateBody = null
      json(200, { reset: true })
      return
    }

    // ---- ListModels ----
    if (url.pathname === '/v1beta/models' && req.method === 'GET') {
      if (!key) return json(403, { error: { code: 403, message: 'Permission denied on the service.', status: 'PERMISSION_DENIED' } })
      if (key === 'bad-key') return json(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } })
      stats.listModels++
      json(200, {
        models: [
          modelCard('gemini-9.9-flash'),
          modelCard('gemini-9.8-flash'),
          modelCard('gemini-1.0-pro'),
          modelCard('text-embedding-004', ['embedContent']),
          modelCard('gemini-tts-mock'), // non-text name — must be filtered by the ranker
          modelCard('mock-gemma-3-4b'), // non-gemini prefix — must be filtered too
        ],
      })
      return
    }

    // ---- generateContent / streamGenerateContent ----
    const m = url.pathname.match(/^\/v1beta\/models\/([^:]+):(generateContent|streamGenerateContent)$/)
    if (m && req.method === 'POST') {
      const [, model, action] = m
      if (!key) return json(403, { error: { code: 403, message: 'Permission denied on the service.', status: 'PERMISSION_DENIED' } })
      if (key === 'bad-key') {
        stats.badKeyGenerate++
        return json(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } })
      }

      const bucket = action === 'generateContent' ? stats.generate : stats.stream
      bucket[model] = (bucket[model] ?? 0) + 1

      if (model === 'gemini-9.8-flash') {
        return json(429, {
          error: {
            code: 429,
            message: 'GenerateRequestsPerMinutePerModelPerProject limit reached for gemini-9.8-flash.',
            status: 'RESOURCE_EXHAUSTED',
          },
        })
      }
      if (model === 'gemini-1.0-pro') {
        return json(404, { error: { code: 404, message: 'models/gemini-1.0-pro is not found for API version v1beta.', status: 'NOT_FOUND' } })
      }

      let body = {}
      try {
        body = JSON.parse(raw || '{}')
      } catch { /* keep {} */ }

      if (action === 'generateContent') {
        stats.lastGenerateBody = body
        return json(200, replyPayload(model, body))
      }
      // stream — three deltas of the same reply text
      const full = replyPayload(model, body).candidates[0].content.parts[0].text
      const third = Math.ceil(full.length / 3)
      const cuts = [full.slice(0, third), full.slice(third, 2 * third), full.slice(2 * third)]
      return sse(
        res,
        cuts.map((t) => ({ candidates: [{ content: { role: 'model', parts: [{ text: t }] }, finishReason: 'STOP' }] })),
      )
    }

    json(404, { error: { code: 404, message: `Unknown mock route: ${req.method} ${url.pathname}` } })
  })
})

server.listen(PORT, '127.0.0.1', () => console.log(`mock-gemini listening on http://127.0.0.1:${PORT}`))
