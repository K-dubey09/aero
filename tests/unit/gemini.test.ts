import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  toGeminiContents,
  extractGeminiText,
  finishReasonOf,
  parseGeminiSse,
  extractJson,
  rankGeminiModels,
  geminiThinkingConfig,
  MIN_ANSWER_CHARS,
} from '../../src/lib/gemini'

test('toGeminiContents maps leading assistant turns into the system instruction', () => {
  const { system, contents } = toGeminiContents([
    { role: 'assistant', content: 'You are AERO.' },
    { role: 'assistant', content: 'Ground rules.' },
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Hi' },
    { role: 'user', content: 'Is the air bad?' },
  ])
  assert.equal(system, 'You are AERO.\n\nGround rules.')
  assert.deepEqual(
    contents.map((c) => c.role),
    ['user', 'model', 'user'],
  )
  assert.equal(contents[0].parts[0].text, 'Hello')
  assert.equal(contents[1].parts[0].text, 'Hi')
})

test('toGeminiContents merges consecutive same-role turns', () => {
  const { contents } = toGeminiContents([
    { role: 'user', content: 'a' },
    { role: 'user', content: 'b' },
    { role: 'assistant', content: 'c' },
    { role: 'assistant', content: 'd' },
  ])
  assert.deepEqual(
    contents.map((c) => ({ role: c.role, n: c.parts.length })),
    [{ role: 'user', n: 2 }, { role: 'model', n: 2 }],
  )
  assert.deepEqual(contents[0].parts.map((p) => p.text), ['a', 'b'])
})

test('toGeminiContents keeps everything as user turns when there is no system preamble', () => {
  const { system, contents } = toGeminiContents([
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' },
  ])
  assert.equal(system, null)
  assert.equal(contents.length, 3)
})

test('toGeminiContents drops empty messages and ignores unknown roles', () => {
  const { contents, system } = toGeminiContents([
    { role: 'system', content: 'ignored-role' },
    { role: 'user', content: '' },
    { role: 'user', content: 'real' },
  ])
  assert.equal(system, null)
  assert.equal(contents.length, 1)
  assert.equal(contents[0].parts[0].text, 'real')
})

test('extractGeminiText joins multi-part answers', () => {
  const text = extractGeminiText({
    candidates: [{ content: { parts: [{ text: 'AQI ' }, { text: '305' }] } }],
  })
  assert.equal(text, 'AQI 305')
})

test('extractGeminiText throws on provider-side blocks', () => {
  assert.throws(
    () => extractGeminiText({ promptFeedback: { blockReason: 'SAFETY' } }),
    /blocked/,
  )
})

test('extractGeminiText never surfaces thinking summaries as answer text', () => {
  // thinking models stream reasoning parts marked thought:true before the
  // real answer — those must not leak into the reply (the "cut after 1-2
  // words" bug) even when they are the only parts of a chunk
  const thoughtOnly = extractGeminiText({
    candidates: [{ content: { parts: [{ text: 'Let me reason about PM2.5...', thought: true }] } }],
  })
  assert.equal(thoughtOnly, '')
  const mixed = extractGeminiText({
    candidates: [{
      content: {
        parts: [
          { text: 'Reasoning step...', thought: true },
          { text: 'AQI is ' },
          { text: '305 today.' },
        ],
      },
    }],
  })
  assert.equal(mixed, 'AQI is 305 today.')
})

test('finishReasonOf reads the candidate verdict for budget-exhaustion detection', () => {
  assert.equal(finishReasonOf({ candidates: [{ finishReason: 'MAX_TOKENS' }] }), 'MAX_TOKENS')
  assert.equal(finishReasonOf({ candidates: [{ finishReason: 'STOP' }] }), 'STOP')
  assert.equal(finishReasonOf({}), null)
})

test('MIN_ANSWER_CHARS flags orphan answers while letting normal short replies pass', () => {
  assert.equal(MIN_ANSWER_CHARS >= 20, true)
  assert.equal(MIN_ANSWER_CHARS < 100, true)
})

test('parseGeminiSse splits frames and keeps the partial tail', () => {
  const chunk = 'data: {"a":1}\n\ndata: {"a":2}\n\ndata: {"a"'
  const { payloads, rest } = parseGeminiSse(chunk)
  assert.equal(payloads.length, 2)
  assert.deepEqual(payloads, [{ a: 1 }, { a: 2 }])
  assert.equal(rest, 'data: {"a"')
  // tail completes on the next feed
  const done = parseGeminiSse(rest + ':3}\n\n')
  assert.deepEqual(done.payloads, [{ a: 3 }])
})

test('extractJson survives fences and prose wrapping', () => {
  assert.deepEqual(extractJson<{ x: number }>('{"x":1}'), { x: 1 })
  assert.deepEqual(extractJson<{ x: number }>('```json\n{"x":2}\n```'), { x: 2 })
  assert.deepEqual(extractJson<{ x: number }>('Sure! {"x":3} hope that helps'), { x: 3 })
  assert.equal(extractJson('no json here'), null)
})

test('rankGeminiModels prefers immediate-streaming 2.5 over thinking-era 3.x', () => {
  const ranked = rankGeminiModels([
    'gemini-2.0-flash',
    'gemini-2.5-flash',
    'gemini-3.6-flash',
    'gemini-3.6-flash-preview',
    'gemini-2.5-flash-lite',
    'gemini-2.5-pro',
    'gemini-flash-latest',
    'text-embedding-004',
    'gemini-2.5-flash-preview-tts',
    'gemini-2.5-flash-native-audio',
    'gemini-2.5-flash-image',
    'gemini-2.5-flash-thinking',
  ])
  // thinking-era generations (3.x) answer only after a ~45s silent preamble
  // that serverless SSE kills — 2.5 (thinkingBudget: 0) streams immediately
  // and wins for the default unpinned chain
  assert.equal(ranked[0], 'gemini-2.5-flash')
  // no-think generations (2.5 / 2.0, immediate streaming) outrank the
  // thinking-era 3.x flash (best = lowest index)
  assert.ok(ranked.indexOf('gemini-2.0-flash') < ranked.indexOf('gemini-3.6-flash'))
  assert.ok(ranked.indexOf('gemini-3.6-flash') < ranked.indexOf('gemini-2.5-pro'))
  // stable release beats its preview twin
  assert.ok(ranked.indexOf('gemini-3.6-flash-preview') > ranked.indexOf('gemini-3.6-flash'))
  // full flash beats lite
  assert.ok(ranked.indexOf('gemini-2.5-flash-lite') > ranked.indexOf('gemini-2.5-flash'))
  // thinking variant deprioritised (slower / pricier)
  assert.ok(ranked.indexOf('gemini-2.5-flash-thinking') > ranked.indexOf('gemini-2.5-flash'))
  // non-text endpoints (embedding / tts / audio / image) are dropped
  assert.ok(!ranked.includes('text-embedding-004'))
  assert.ok(!ranked.includes('gemini-2.5-flash-preview-tts'))
  assert.ok(!ranked.includes('gemini-2.5-flash-native-audio'))
  assert.ok(!ranked.includes('gemini-2.5-flash-image'))
})

test('rankGeminiModels dedupes and keeps unknown future generations rankable', () => {
  assert.deepEqual(rankGeminiModels(['gemini-2.0-flash', 'gemini-2.0-flash']), ['gemini-2.0-flash'])
  // a hypothetical future flash (e.g. 3.8) is rankable — but the empirical
  // serverless penalty keeps 2.5-flash ahead of it unless GEMINI_MODEL pins it
  const ranked = rankGeminiModels(['gemini-2.5-flash', 'gemini-3.8-flash'])
  assert.equal(ranked[0], 'gemini-2.5-flash')
})

test('geminiThinkingConfig switches style by generation', () => {
  assert.deepEqual(geminiThinkingConfig('gemini-2.5-flash'), { thinkingBudget: 0 })
  assert.deepEqual(geminiThinkingConfig('gemini-3-flash-preview'), { thinkingLevel: 'low' })
  assert.deepEqual(geminiThinkingConfig('gemini-3.6-flash'), { thinkingLevel: 'low' })
  assert.deepEqual(geminiThinkingConfig('gemini-flash-latest'), { thinkingLevel: 'low' })
  assert.equal(geminiThinkingConfig('gemini-2.0-flash'), null)
})
