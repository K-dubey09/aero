/**
 * Local AI tier tests — pure-function coverage for the ≤150 MB SLM pipeline:
 * prompt contract, answer validation, hallucination gates and the feature
 * flag. No model download, no network, no DB (the runtime pieces are
 * exercised by `npm run smoke:slm`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  localSlmAllowed,
  buildGroundedMessages,
  validateLocalAnswer,
  noInventedNumbers,
  groundedEnough,
} from '../../src/lib/local-ai'
import { composeSkeleton } from '../../src/lib/local-brain'
import { adviceForCategory } from '../../src/lib/rag-core'

test('localSlmAllowed honours the off/auto/on contract', () => {
  assert.equal(localSlmAllowed('off'), false)
  assert.equal(localSlmAllowed('OFF'), false)
  assert.equal(localSlmAllowed(undefined), true) // auto default
  assert.equal(localSlmAllowed('auto'), true)
  assert.equal(localSlmAllowed('on'), true)
})

const FACTS = [
  'Location: Raisina Hill · Delhi',
  'Current AQI (CPCB): 338 — category "Very Poor"',
  'Dominant pollutant: PM2.5',
  'Cleanest 3-hour window ahead: 13:00-16:00',
]

test('buildGroundedMessages composes system + facts + example + question', () => {
  const msgs = buildGroundedMessages({
    question: 'Should I go for a run?',
    facts: FACTS,
    knowledge: [{ title: 'Mask guidance', body: 'AQI 301+: N95 for everyone outdoors.', kind: 'knowledge' }],
    history: [],
    lang: 'en',
    surface: 'web',
  })
  assert.equal(msgs[0].role, 'system')
  const sys = msgs[0].content
  assert.ok(sys.includes('FACTS'), 'facts block present')
  assert.ok(sys.includes('338'), 'real AQI in prompt')
  assert.ok(sys.includes('N95 for everyone outdoors'), 'knowledge injected')
  assert.ok(sys.includes('EXAMPLE ANSWER'), 'few-shot example present (no template)')
  assert.ok(sys.includes('Should I go for a run?'), 'question present')
})

test('buildGroundedMessages switches to the rewrite contract when a template answer exists', () => {
  const msgs = buildGroundedMessages({
    question: 'run?',
    facts: FACTS,
    knowledge: [],
    history: [],
    lang: 'en',
    surface: 'web',
    templateAnswer: 'AQI is 338 (Very Poor) right now. Avoid outdoor exertion.',
  })
  const sys = msgs[0].content
  assert.ok(sys.includes('DRAFT ANSWER'), 'rewrite contract active')
  assert.ok(sys.includes('AQI is 338 (Very Poor) right now'), 'template embedded verbatim')
  assert.ok(!sys.includes('EXAMPLE ANSWER'), 'fixed example replaced')
})

test('buildGroundedMessages caps knowledge at 2 when facts exist and trims history to 4', () => {
  const kn = ['a', 'b', 'c', 'd', 'e'].map((k) => ({ title: k, body: `body ${k}`, kind: 'knowledge' }))
  const hist = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` }))
  const msgs = buildGroundedMessages({ question: 'q', facts: FACTS, knowledge: kn, history: hist, lang: 'en', surface: 'web' })
  const sys = msgs[0].content
  assert.ok(sys.includes('body d') === false, 'knowledge capped at 2 with facts')
  assert.equal(msgs.length, 1 + 4, 'system (question inside) + last-4 history')
})

test('validateLocalAnswer strips debris, lead-ins and refusals', () => {
  assert.equal(validateLocalAnswer('**AQI** is `338` today, masks advised.'), 'AQI is 338 today, masks advised.')
  assert.equal(
    validateLocalAnswer('The correct response would be: AQI is 338 right now and masks are advised for everyone outdoors.'),
    'AQI is 338 right now and masks are advised for everyone outdoors.',
  )
  assert.equal(validateLocalAnswer("I'm sorry, I cannot help with that"), null)
  assert.equal(validateLocalAnswer('too short'), null)
  const long = 'word '.repeat(300)
  const cut = validateLocalAnswer(long)
  assert.ok(cut && cut.length <= 701, 'long answers cut at the sentence boundary')
})

test('noInventedNumbers blocks fabricated readings and allows copied ones', () => {
  const grounding = FACTS.join(' ')
  assert.equal(noInventedNumbers('AQI is 338 (Very Poor) — wear N95', grounding), true)
  assert.equal(noInventedNumbers('AQI is 250 (Poor) — wear a mask', grounding), false)
  assert.equal(noInventedNumbers('Masks are advised outdoors today.', grounding), true)
})

test('groundedEnough enforces overlap + mandatory data echo', () => {
  const grounding = FACTS.join(' ') + ' N95 masks filter fine particles.'
  // fluent but unrelated hallucination → rejected
  assert.equal(groundedEnough('The inspection scheduled for the cleanup will begin shortly at dawn.', grounding), false)
  // data answer missing the AQI number → rejected
  assert.equal(groundedEnough('Air is very poor today so avoid going outside for runs.', grounding), false)
  // grounded data answer → accepted
  assert.equal(
    groundedEnough('AQI is 338 (Very Poor) right now, so avoid outdoor exertion and wear N95 masks outside.', grounding),
    true,
  )
  // knowledge-only question (no mandatory data) — grounded summary accepted
  assert.equal(groundedEnough('N95 masks filter fine particles well.', 'N95 masks filter fine particles.'), true)
})

test('adviceForCategory maps every CPCB band deterministically', () => {
  assert.match(adviceForCategory('Severe'), /hazardous/)
  assert.match(adviceForCategory('Very Poor'), /N95/)
  assert.match(adviceForCategory('Poor'), /Shorten outdoor time/)
  assert.match(adviceForCategory('Moderate'), /sensitive groups/)
  assert.match(adviceForCategory('Satisfactory'), /comfortable/)
  assert.match(adviceForCategory('Good'), /clean/)
  assert.match(adviceForCategory(undefined), /dashboard/)
})

test('composeSkeleton builds a correct-by-construction answer from known fact shapes', () => {
  const s = composeSkeleton(FACTS, 'should I run?')
  assert.ok(s?.includes('338'), 'AQI copied')
  assert.ok(s?.includes('Very Poor'), 'category copied')
  assert.ok(s?.includes('PM2.5'), 'dominant parsed')
  assert.ok(s?.includes('13:00-16:00'), 'window parsed')
  assert.ok(s?.includes('N95'), 'band advice present')
  // tool-assist fact shape (single line)
  const tool = composeSkeleton(['LIVE SNAPSHOT Mumbai: AQI 152 — category "Moderate", dominant PM10'], '')
  assert.ok(tool?.includes('152') && tool?.includes('Moderate') && tool?.includes('Mumbai'))
  // nothing parseable → null (caller keeps its own canned reply)
  assert.equal(composeSkeleton([], 'hi'), null)
  assert.equal(composeSkeleton(['Random chatter with no data'], 'hi'), null)
})
