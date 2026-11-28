/**
 * Mock Gemini endpoint for the agent-loop E2E check (no real API key needed).
 *
 * Behaviour:
 *   request WITHOUT a functionResponse part  → reply with a functionCall
 *     (get_air_snapshot { place: 'Ghaziabad' })
 *   request WITH a functionResponse part     → reply with final text that
 *     QUOTES the AQI found inside the tool result — proving real data flowed
 *     through the whole loop: model → tool → engine → model → answer.
 *
 * Env: MOCK_PORT (default 4545)
 */
import http from 'node:http'

const PORT = Number(process.env.MOCK_PORT ?? 4545)

function textPart(t) {
  return { text: t }
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    if (req.method === 'GET' && req.url.startsWith('/v1beta/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          models: [
            { name: 'models/mock-flash', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
      )
      return
    }
    if (req.method === 'POST' && req.url.includes(':generateContent')) {
      let payload
      try {
        payload = JSON.parse(body)
      } catch {
        res.writeHead(400).end('{}')
        return
      }
      const contents = payload?.contents ?? []
      const hasToolResult = contents.some((c) =>
        (c.parts ?? []).some((p) => p.functionResponse),
      )
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (!hasToolResult) {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: 'get_air_snapshot', args: { place: 'Ghaziabad' } } }],
                },
                finishReason: 'STOP',
              },
            ],
          }),
        )
        return
      }
      // final pass — find the tool result and quote the REAL aqi from it
      let aqi = null
      let label = ''
      for (const c of contents) {
        for (const p of c.parts ?? []) {
          if (p.functionResponse?.response?.result) {
            try {
              const parsed = JSON.parse(p.functionResponse.response.result)
              if (Number.isFinite(parsed.aqi)) {
                aqi = parsed.aqi
                label = parsed.label ?? ''
              }
            } catch { /* non-JSON result */ }
          }
        }
      }
      if (aqi == null) {
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [textPart('The tool result carried no numeric AQI — loop integrity FAILED.')] }, finishReason: 'STOP' }],
          }),
        )
        return
      }
      const answer = `Mock loop verified: ${label || 'the place'} is at AQI ${aqi} right now — the tool result really flowed through the agent loop end to end.`
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [textPart(answer)] }, finishReason: 'STOP' }],
        }),
      )
      return
    }
    res.writeHead(404).end('{}')
  })
})

server.listen(PORT, '127.0.0.1', () => console.log(`mock gemini on http://127.0.0.1:${PORT}`))
