import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aiChatText, aiChatStream, __resetGeminiState, type AiMessage } from '../../src/lib/ai-provider'
import { __resetQuota } from '../../src/lib/ai-quota'

/**
 * Exercises the Gemini fallback engine against a scripted fake fetch — no
 * network involved. Covers: model discovery, 429 skip, 404 skip, empty-completion
 * skip, sticky fatal errors (fail fast) and the static chain when discovery is down.
 */

const BASE = 'http://gemini-mock.test/v1beta'

/** Temporarily swap process.env values, restore afterwards. */
async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k]
    if (env[k] === undefined) delete process.env[k]
    else process.env[k] = env[k]
  }
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

/** Scriptable fake fetch: handlers run in order, last one repeats. */
function fakeFetch(handlers: Array<(url: string) => Response>) {
  const calls: string[] = []
  let i = 0
  const impl = (url: string | URL): Response => {
    const u = String(url)
    calls.push(u)
    const h = handlers[Math.min(i, handlers.length - 1)]
    i++
    return h(u)
  }
  ;(impl as unknown as { calls: string[] }).calls = calls
  return impl as unknown as typeof fetch & { calls: string[] }
}

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const okBody = (model: string) => ({
  candidates: [{ content: { role: 'model', parts: [{ text: `${model} says hi` }] }, finishReason: 'STOP' }],
})

const listModels = {
  models: [
    { name: 'models/gemini-9.9-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-9.8-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/gemini-tts-mock', supportedGenerationMethods: ['generateContent'] },
  ],
}

const genUrl = (model: string, action = 'generateContent') => `${BASE}/models/${model}:${action}`
const isStreamGen = (url: string) => url.includes(':streamGenerateContent')
const isList = (url: string) => url.includes('/models?')
const isGen = (url: string) => url.includes(':generateContent')

const MESSAGES: AiMessage[] = [
  { role: 'assistant', content: 'system prompt' },
  { role: 'user', content: 'hello' },
]

/**
 * Installs the fake fetch, runs aiChatText once, reports outcome + every URL
 * fetched (survives both success and failure paths).
 */
async function runCase(
  handlers: Array<(url: string) => Response>,
  env: Record<string, string | undefined> = {},
  keepState = false,
) {
  const fetchImpl = fakeFetch(handlers)
  const savedFetch = globalThis.fetch
  globalThis.fetch = fetchImpl as unknown as typeof fetch
  __resetGeminiState()
  __resetQuota() // the pacing governor must not leak cooldowns between cases
  try {
    const outcome = await withEnv(
      {
        GEMINI_API_KEY: 'test-key',
        GEMINI_BASE_URL: BASE,
        GEMINI_MODEL: undefined,
        AI_MODEL: undefined,
        AI_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        AI_PROVIDER: undefined,
        GOOGLE_API_KEY: undefined,
        GOOGLE_GENERATIVE_AI_API_KEY: undefined,
        ...env,
      },
      async () => {
        try {
          return { result: await aiChatText(MESSAGES), error: null as Error | null }
        } catch (e) {
          return { result: null as string | null, error: e as Error }
        }
      },
    )
    return { ...outcome, calls: fetchImpl.calls }
  } finally {
    globalThis.fetch = savedFetch
    if (!keepState) __resetGeminiState()
  }
}

test('negotiates the best discovered model and passes system + contents', async () => {
  const { result, calls } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected call' } })),
    (url) => (isGen(url) ? jsonRes(200, okBody('gemini-9.9-flash')) : jsonRes(200, listModels)),
  ])
  assert.match(result!, /gemini-9\.9-flash says hi/)
  assert.ok(calls.some((c) => isList(c)), 'discovery call made')
  assert.ok(calls.some((c) => c === genUrl('gemini-9.9-flash')), 'best model called')
})

test('skips a 429 quota model and answers on the next candidate', async () => {
  const { result, calls } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'GenerateRequestsPerMinutePerModelPerProject' } }) : jsonRes(200, listModels)),
    (url) => (isGen(url) ? jsonRes(200, okBody('gemini-9.8-flash')) : jsonRes(200, listModels)),
  ])
  assert.match(result!, /gemini-9\.8-flash says hi/)
  assert.ok(calls.some((c) => c === genUrl('gemini-9.9-flash')), 'quota model attempted first')
  assert.ok(calls.some((c) => c === genUrl('gemini-9.8-flash')), 'next candidate answered')
})

test('skips a 404 retired model and answers on the next candidate', async () => {
  const { result, calls } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(404, { error: { status: 'NOT_FOUND', message: 'models/gemini-9.9-flash is not found' } }) : jsonRes(200, listModels)),
    (url) => (isGen(url) ? jsonRes(200, okBody('gemini-9.8-flash')) : jsonRes(200, listModels)),
  ])
  assert.match(result!, /gemini-9\.8-flash says hi/)
  assert.ok(calls.some((c) => c === genUrl('gemini-9.9-flash')))
  assert.ok(calls.some((c) => c === genUrl('gemini-9.8-flash')))
})

test('skips empty completions and answers on the next candidate', async () => {
  const { result, calls } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(200, { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }) : jsonRes(200, listModels)),
    (url) => (isGen(url) ? jsonRes(200, { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }) : jsonRes(200, listModels)),
    (url) => (isGen(url) ? jsonRes(200, okBody('gemini-9.8-flash')) : jsonRes(200, listModels)),
  ])
  assert.match(result!, /gemini-9\.8-flash says hi/)
  // empty(9.9 + thinking) → empty(9.9 without thinking) → healthy 9.8
  assert.equal(calls.filter(isGen).length, 3, calls.join(' | '))
})

test('invalid key fails fast on the FIRST generate call (no chain burn)', async () => {
  const { error, calls } = await runCase([
    (url) => (isList(url) ? jsonRes(400, { error: { message: 'API key not valid. Please pass a valid API key.' } }) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(400, { error: { message: 'API key not valid. Please pass a valid API key.' } }) : jsonRes(400, { error: { message: 'API key not valid.' } })),
  ])
  assert.ok(error, 'call rejected')
  assert.match(error!.message, /API key/i)
  assert.match(error!.message, /GEMINI_API_KEY/i, 'remediation mentions the env var')
  const genCalls = calls.filter(isGen)
  assert.equal(genCalls.length, 1, `exactly one generate attempt, got ${genCalls.length}`)
})

test('sticky fatal error short-circuits the next call completely', async () => {
  // 1. poison the state with a bad key (keepState: fatal cache must survive)
  const { error } = await runCase(
    [
      (url) => (isList(url) ? jsonRes(400, { error: { message: 'API key not valid.' } }) : jsonRes(500, { error: { message: 'unexpected' } })),
      (url) => (isGen(url) ? jsonRes(400, { error: { message: 'API key not valid.' } }) : jsonRes(400, { error: { message: 'API key not valid.' } })),
    ],
    {},
    true,
  )
  assert.ok(error, 'first call rejected')

  // 2. next call must fail without touching the network at all
  const savedFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = ((...a: unknown[]) => {
    fetchCalls++
    return Promise.resolve(jsonRes(200, okBody('anything')))
  }) as unknown as typeof fetch
  try {
    await withEnv({ GEMINI_API_KEY: 'test-key', GEMINI_BASE_URL: BASE }, async () => {
      await assert.rejects(() => aiChatText(MESSAGES), /API key/i)
    })
  } finally {
    globalThis.fetch = savedFetch
    __resetGeminiState()
  }
  assert.equal(fetchCalls, 0, 'sticky fatal avoids all network traffic')
})

test('geo-blocked key surfaces a clear region message', async () => {
  const { error } = await runCase([
    (url) => (isList(url) ? jsonRes(400, { error: { message: 'User location is not supported for the API use.' } }) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(400, { error: { message: 'User location is not supported for the API use.' } }) : jsonRes(400, { error: { message: 'User location is not supported' } })),
  ])
  assert.ok(error)
  assert.match(error!.message, /region/i)
})

test('uses the static chain when discovery is unreachable', async () => {
  const { result, calls } = await runCase([
    (url) => (isList(url) ? jsonRes(500, { error: { message: 'discovery down' } }) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(200, okBody('gemini-3.8-flash')) : jsonRes(500, { error: { message: 'discovery down' } })),
  ])
  assert.match(result!, /gemini-3.8-flash says hi/)
  assert.ok(calls.some((c) => c === genUrl('gemini-3.8-flash')), 'static chain head attempted')
})

test('all-quota exhaustion produces an actionable message', async () => {
  const { error } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'quota' } }) : jsonRes(200, listModels)),
  ])
  assert.ok(error)
  assert.match(error!.message, /quota/i)
})

/* ------------------------------------------------------------ streaming recovery */

/** Same env + fetch swap as runCase, but drives aiChatStream and collects deltas. */
async function runStreamCase(handlers: Array<(url: string) => Response>) {
  const fetchImpl = fakeFetch(handlers)
  const savedFetch = globalThis.fetch
  globalThis.fetch = fetchImpl as unknown as typeof fetch
  __resetGeminiState()
  __resetQuota()
  try {
    const outcome = await withEnv(
      {
        GEMINI_API_KEY: 'test-key',
        GEMINI_BASE_URL: BASE,
        GEMINI_MODEL: undefined,
        AI_MODEL: undefined,
        AI_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        AI_PROVIDER: undefined,
        GOOGLE_API_KEY: undefined,
        GOOGLE_GENERATIVE_AI_API_KEY: undefined,
      },
      async () => {
        const chunks: string[] = []
        let error: Error | null = null
        try {
          for await (const d of aiChatStream(MESSAGES)) chunks.push(d)
        } catch (e) {
          error = e as Error
        }
        return { chunks, error }
      },
    )
    return { ...outcome, calls: fetchImpl.calls }
  } finally {
    globalThis.fetch = savedFetch
    __resetGeminiState()
  }
}

const sseChunk = (payload: unknown) =>
  new Response(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })

test('a mid-stream kill before a real answer hands over to the next candidate', async () => {
  // candidate 1 delivers one tiny fragment, then the connection dies — the
  // exact serverless egress pattern that used to leave a 1-2 word orphan
  const cutStream = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Air is ' }] } }] })}\n\n`,
          ),
        )
        // deliver the fragment first, kill the connection afterwards — the
        // real-world pattern (chunk 1 arrives, then the socket dies)
        setTimeout(() => controller.error(new Error('terminated')), 5)
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
  const { chunks, error, calls } = await runStreamCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    () => cutStream,
    (url) => (isStreamGen(url) ? sseChunk(okBody('gemini-9.8-flash')) : jsonRes(200, listModels)),
  ])
  const joined = chunks.join('')
  assert.ok(!error, `stream completed without error (got: ${error?.message})`)
  assert.match(joined, /gemini-9\.8-flash says hi/, 'next candidate completed the answer')
  assert.ok(calls.filter((c) => isStreamGen(c)).length >= 2, 'chain moved past the killed candidate')
})

test('a mid-stream kill after a real answer propagates (no duplicated answer)', async () => {
  const longAnswer = 'x'.repeat(200)
  const cutAfterAnswer = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: longAnswer }] } }] })}\n\n`,
          ),
        )
        setTimeout(() => controller.error(new Error('terminated')), 5)
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
  const { chunks, error, calls } = await runStreamCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    () => cutAfterAnswer,
    (url) => (isStreamGen(url) ? sseChunk(okBody('gemini-9.8-flash')) : jsonRes(200, listModels)),
  ])
  assert.ok(error, 'the failure surfaces instead of appending a second answer')
  assert.equal(chunks.join('').includes('gemini-9.8-flash says hi'), false, 'no duplicate answer appended')
  assert.equal(calls.filter((c) => isStreamGen(c)).length, 1, 'only one generate attempt')
})

test('invalid key fails fast on the first STREAM call too (no chain burn)', async () => {
  const { error, calls } = await runStreamCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isStreamGen(url) ? jsonRes(401, { error: { message: 'API key not valid' } }) : jsonRes(200, listModels)),
  ])
  assert.ok(error)
  assert.match(error!.message, /rejected the API key/i)
  assert.equal(calls.filter((c) => isStreamGen(c)).length, 1, 'fatal auth stops the chain')
})

test('free-tier daily exhaustion fails fast with a truthful message (no chain burn)', async () => {
  const { error, calls } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) =>
      isGen(url)
        ? jsonRes(429, {
            error: {
              status: 'RESOURCE_EXHAUSTED',
              message: 'You exceeded your current quota. quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier.',
            },
          })
        : jsonRes(200, listModels),
  ])
  assert.ok(error)
  assert.match(error!.message, /free-tier daily quota/i)
  assert.equal(calls.filter((c) => isGen(c)).length, 1, 'project-wide exhaustion stops the chain at the first 429')
})

test('per-minute RPM stays transient (no fatal stickiness)', async () => {
  const { result, error } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) =>
      isGen(url)
        ? jsonRes(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'GenerateRequestsPerMinutePerProjectPerModel' } })
        : jsonRes(200, listModels),
    (url) => (isGen(url) ? jsonRes(200, okBody('gemini-9.8-flash')) : jsonRes(200, listModels)),
  ])
  assert.ok(!error, 'a per-minute 429 is a cooldown, not a fatal verdict')
  assert.match(result!, /gemini-9\.8-flash says hi/)
})

test("Google's 'billing details' wording on a FreeTier 429 still classifies as daily quota", async () => {
  // real observed body: the MESSAGE says "check your plan and billing
  // details" even for plain free-tier daily exhaustion — the quotaId is
  // the reliable signal and it sits deeper in the JSON
  const body = {
    error: {
      code: 429,
      message:
        'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', subject: 'test' }] },
      ],
    },
  }
  const { error } = await runCase([
    (url) => (isList(url) ? jsonRes(200, listModels) : jsonRes(500, { error: { message: 'unexpected' } })),
    (url) => (isGen(url) ? jsonRes(429, body) : jsonRes(200, listModels)),
  ])
  assert.ok(error)
  assert.match(error!.message, /free-tier daily quota/i)
  assert.doesNotMatch(error!.message, /requires billing/i)
})
