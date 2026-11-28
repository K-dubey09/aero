/**
 * AERO Agent unit tests — pure parts only (no network, no DB):
 *  - function-call extraction from Gemini responses (the agent loop's parser)
 *  - functionCall / functionResponse content builders (loop protocol)
 *  - the hybrid Telegram routing policy (fast-path vs agent)
 *  - place-mention counting + other-location detection (cache bypass rule)
 *  - local place resolution (city list, no geocoding)
 *  - conversation-memory trimming
 *  - tool declaration sanity (every declared tool has an executor name)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractGeminiCalls,
  functionCallContents,
  functionResponseContent,
} from '../../src/lib/gemini'
import {
  AGENT_SYSTEM_PROMPT,
  AGENT_TOOLS,
  placeMentionCount,
  mentionsOtherLocation,
  resolveAgentPlace,
  routeTelegram,
  trimMemory,
  type AgentTurn,
} from '../../src/lib/agent'

/* ------------------------------------------------------------ extractGeminiCalls */

test('extractGeminiCalls pulls functionCall parts and normalises args', () => {
  const calls = extractGeminiCalls({
    candidates: [
      {
        content: {
          parts: [
            { text: 'thinking about which tool…', thought: true },
            { functionCall: { name: 'get_air_snapshot', args: { place: 'Noida Sector 62' } } },
          ],
        },
      },
    ],
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'get_air_snapshot')
  assert.deepEqual(calls[0].args, { place: 'Noida Sector 62' })
})

test('extractGeminiCalls drops malformed calls and normalises null args', () => {
  const calls = extractGeminiCalls({
    candidates: [
      {
        content: {
          parts: [
            { functionCall: {} }, // no name → dropped
            { functionCall: { name: '  family_profiles  ' } }, // no args → {}
            { functionCall: { name: 'x', args: 'not-an-object' } }, // bad args → {}
            { text: 'plain answer' },
          ],
        },
      },
    ],
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].name, 'family_profiles')
  assert.deepEqual(calls[0].args, {})
  assert.equal(calls[1].name, 'x')
  assert.deepEqual(calls[1].args, {})
})

test('extractGeminiCalls returns [] for plain text answers and junk input', () => {
  assert.deepEqual(extractGeminiCalls({ candidates: [{ content: { parts: [{ text: 'AQI is 320 (Severe).' }] } }] }), [])
  assert.deepEqual(extractGeminiCalls({}), [])
  assert.deepEqual(extractGeminiCalls(null), [])
})

/* ------------------------------------------------------------ loop protocol builders */

test('functionCallContents echoes every call as one model content', () => {
  const c = functionCallContents([
    { name: 'get_air_snapshot', args: { place: 'Delhi' } },
    { name: 'family_profiles', args: {} },
  ])
  assert.equal(c.role, 'model')
  assert.equal(c.parts.length, 2)
  assert.deepEqual(c.parts[0].functionCall, { name: 'get_air_snapshot', args: { place: 'Delhi' } })
})

test('functionResponseContent wraps the result under the tool name', () => {
  const c = functionResponseContent('get_air_snapshot', { aqi: 320 })
  assert.equal(c.role, 'user')
  const fr = c.parts[0].functionResponse as { name: string; response: { result: string } }
  assert.equal(fr.name, 'get_air_snapshot')
  assert.equal(fr.response.result, JSON.stringify({ aqi: 320 }))
})

/* ------------------------------------------------------------ hybrid routing */

test('routeTelegram keeps simple intents on the instant fast-path', () => {
  assert.equal(routeTelegram('hi'), 'fast')
  assert.equal(routeTelegram('hello bot'), 'fast')
  assert.equal(routeTelegram("what's the aqi here"), 'fast')
  assert.equal(routeTelegram('aqi'), 'fast')
  assert.equal(routeTelegram('aqi yahan kaisa hai'), 'fast')
  assert.equal(routeTelegram('should I wear a mask?'), 'fast')
  assert.equal(routeTelegram('kya mask pehnu'), 'fast')
  assert.equal(routeTelegram('thanks a lot'), 'fast')
  assert.equal(routeTelegram('what is pm2.5'), 'fast')
  assert.equal(routeTelegram('can the kids play outside today'), 'fast')
  assert.equal(routeTelegram('best time to open windows'), 'fast')
})

test('routeTelegram sends comparisons, forecasts and open questions to the agent', () => {
  assert.equal(routeTelegram('compare Delhi and Mumbai air'), 'agent')
  assert.equal(routeTelegram('delhi vs mumbai kaun sa better hai'), 'agent')
  assert.equal(routeTelegram('will AQI cross 300 tonight in Ghaziabad'), 'agent')
  assert.equal(routeTelegram('what about Noida tomorrow evening?'), 'agent')
  assert.equal(routeTelegram('which city is cleaner right now between Kanpur and Lucknow'), 'agent')
  assert.equal(routeTelegram('how will the air be in Gurgaon this weekend for my morning jog and evening commute'), 'agent')
})

test('routeTelegram sends settings changes to the agent', () => {
  assert.equal(routeTelegram('set my alert limit to 150'), 'agent')
  assert.equal(routeTelegram('alerts off'), 'agent')
  assert.equal(routeTelegram('change my location to Noida'), 'agent')
  assert.equal(routeTelegram('remind me when the air gets bad'), 'agent')
})

test('routeTelegram sends multi-place asks and long messages to the agent', () => {
  assert.equal(placeMentionCount('Delhi vs Noida vs Gurgaon'), 3)
  assert.equal(routeTelegram('Delhi Noida Gurgaon ek saath batao'), 'agent')
  const long = 'I am planning a full day out with my family — we want to visit a park in the morning, then drive across the city for lunch, and come back through the industrial belt in the evening; is that a bad idea today?'
  assert.equal(routeTelegram(long), 'agent')
})

test('placeMentionCount counts distinct known cities only', () => {
  assert.equal(placeMentionCount('hello there'), 0)
  assert.equal(placeMentionCount('delhi'), 1)
  assert.equal(placeMentionCount('Delhi aur Delhi phir Delhi'), 1)
  assert.equal(placeMentionCount('Delhi vs Mumbai'), 2)
})

/* ------------------------------------------------------------ cache bypass rule */

test('mentionsOtherLocation detects foreign places and comparisons', () => {
  assert.equal(mentionsOtherLocation('how is the air in Mumbai?', 'Delhi'), true)
  assert.equal(mentionsOtherLocation('compare Delhi and Mumbai', 'Delhi'), true)
  assert.equal(mentionsOtherLocation('what about Gurgaon tomorrow', 'Ghaziabad'), true)
})

test('mentionsOtherLocation stays false for the home city and place-free asks', () => {
  assert.equal(mentionsOtherLocation('how is the air today?', 'Delhi'), false)
  assert.equal(mentionsOtherLocation('delhi ki hawa kaisi hai', 'Delhi, India'), false)
  assert.equal(mentionsOtherLocation('should I wear a mask', 'Delhi'), false)
  assert.equal(mentionsOtherLocation('aqi here', null), false)
})

/* ------------------------------------------------------------ place resolution (local list) */

test('resolveAgentPlace matches the monitored network without network calls', () => {
  const g = resolveAgentPlace('Ghaziabad')
  assert.ok(g)
  assert.equal(g.label, 'Ghaziabad')
  assert.ok(Math.abs(g.lat - 28.6692) < 0.01)

  const fuzzy = resolveAgentPlace('what is the air quality in Delhi right now')
  assert.ok(fuzzy, 'id/containment match finds the embedded city')
  assert.equal(fuzzy.label, 'Delhi (central)', 'the canonical network label wins')

  // vernacular aliases resolve to the network city
  const alias = resolveAgentPlace('Gurgaon')
  assert.ok(alias, 'Gurgaon alias is known')
  assert.equal(alias.label, 'Gurugram')

  assert.equal(resolveAgentPlace(''), null)
  assert.equal(resolveAgentPlace('   '), null)
  assert.equal(resolveAgentPlace('x'.repeat(200)), null, 'over-long place strings are rejected')
})

/* ------------------------------------------------------------ memory trimming */

test('trimMemory keeps valid turns, newest last, capped', () => {
  const turns: AgentTurn[] = []
  for (let i = 0; i < 10; i++) {
    turns.push({ role: 'user', content: `q${i}` })
    turns.push({ role: 'assistant', content: `a${i}` })
  }
  const trimmed = trimMemory(turns)
  assert.equal(trimmed.length, 8)
  assert.equal(trimmed[0].content, 'q6')
  assert.equal(trimmed[7].content, 'a9')
})

test('trimMemory drops junk rows and empty content', () => {
  assert.deepEqual(
    trimMemory([
      { role: 'system', content: 'nope' },
      { role: 'user', content: '   ' },
      null,
      'string',
      { role: 'user', content: 'keep me' },
      { role: 'assistant', content: 'me too' },
    ]),
    [
      { role: 'user', content: 'keep me' },
      { role: 'assistant', content: 'me too' },
    ],
  )
  assert.deepEqual(trimMemory('not an array'), [])
  assert.deepEqual(trimMemory(null), [])
})

/* ------------------------------------------------------------ tool declarations + prompt */

test('every declared agent tool has a unique name, a schema, and an executor-style contract', () => {
  const names = AGENT_TOOLS.map((t) => t.name as string)
  assert.ok(names.length >= 6, 'read + write tools are both declared')
  assert.equal(new Set(names).size, names.length, 'tool names are unique')
  for (const t of AGENT_TOOLS) {
    assert.equal(typeof t.name, 'string')
    assert.equal(typeof t.description, 'string')
    assert.ok((t.description as string).length > 20, 'the model needs an honest description to plan with')
    const params = t.parameters as { type?: string; properties?: Record<string, unknown> }
    assert.equal(params.type, 'object')
    assert.ok(params.properties, 'parameters object present')
  }
  // the write tools are all present (settings changes really work)
  for (const required of ['set_alert_threshold', 'set_alerts_enabled', 'set_home_location']) {
    assert.ok(names.includes(required), `${required} declared`)
  }
})

test('the agent system prompt forbids invented numbers and demands tool grounding', () => {
  assert.match(AGENT_SYSTEM_PROMPT, /ONLY tool results for numbers/)
  assert.match(AGENT_SYSTEM_PROMPT, /get_air_snapshot/)
  assert.match(AGENT_SYSTEM_PROMPT, /do NOT call write tools/i)
  assert.match(AGENT_SYSTEM_PROMPT, /health guide, NOT a doctor/)
})
