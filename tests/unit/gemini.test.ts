import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toGeminiContents, extractGeminiText, parseGeminiSse, extractJson } from '../../src/lib/gemini'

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
