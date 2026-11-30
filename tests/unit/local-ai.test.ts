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
  adviceConsistent,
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

test('buildGroundedMessages composes the FACTS→ANSWER few-shot contract', () => {
  const msgs = buildGroundedMessages({
    question: 'Should I go for a run?',
    facts: FACTS,
    knowledge: [{ title: 'Mask guidance', body: 'AQI 301+: N95 for everyone outdoors.', kind: 'knowledge' }],
    history: [],
    lang: 'en',
    surface: 'web',
  })
  assert.equal(msgs[0].role, 'system')
  assert.ok(msgs[0].content.includes('air-quality copilot'), 'persona present')
  assert.equal(msgs[1].role, 'user')
  assert.ok(msgs[1].content.includes('ANSWER:'), 'demonstration turn ends in the completion cue')
  assert.equal(msgs[2].role, 'assistant')
  assert.ok(msgs[2].content.length > 20, 'demonstrated answer present')
  const real = msgs[msgs.length - 1].content
  assert.ok(real.includes('FACTS'), 'facts block present')
  assert.ok(real.includes('338'), 'real AQI in prompt')
  assert.ok(real.includes('N95 for everyone outdoors'), 'knowledge injected')
  assert.ok(real.includes('Should I go for a run?'), 'question present')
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
  assert.ok(/rewrite/i.test(sys), 'rewrite contract active (short focused system)')
  assert.ok(!sys.includes('copilot'), 'long persona prompt is NOT used on the rewrite path')
  assert.equal(msgs[1].role, 'user')
  assert.ok(msgs[1].content.includes('DRAFT:'), 'demonstration draft turn')
  assert.equal(msgs[2].role, 'assistant')
  assert.ok(msgs[2].content.length > 20, 'demonstrated rewrite present')
  const real = msgs[msgs.length - 1].content
  assert.ok(real.includes('DRAFT: "AQI is 338 (Very Poor) right now. Avoid outdoor exertion."'), 'template embedded verbatim')
  assert.ok(real.trim().endsWith('REWRITE:'), 'pattern-completion cue')
})

test('buildGroundedMessages caps knowledge at 2 when facts exist and trims history to 2', () => {
  const kn = ['a', 'b', 'c', 'd', 'e'].map((k) => ({ title: k, body: `body ${k}`, kind: 'knowledge' }))
  const hist = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` }))
  const msgs = buildGroundedMessages({ question: 'q', facts: FACTS, knowledge: kn, history: hist, lang: 'en', surface: 'web' })
  const real = msgs[msgs.length - 1].content
  assert.ok(real.includes('body b'), 'first knowledge chunk injected')
  assert.ok(real.includes('body d') === false, 'knowledge capped at 2 with facts')
  // system + demonstrated pair + last-2 history + real turn
  assert.equal(msgs.length, 3 + 2 + 1, 'few-shot skeleton + trimmed history')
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

test('adviceConsistent blocks advice flips but allows faithful rewrites', () => {
  const unsafe = 'AQI is 338 (Very Poor) right now — outdoor plans look fine today, and everyone can join.'
  const safe = 'Raisina Hill is at AQI 338 (Very Poor) right now — uncomfortable air for most people, and sensitive families can head indoors as usual.'
  const negSkeleton = 'AQI is 338 (Very Poor) right now. Avoid outdoor exertion; wear N95 masks outside.'
  const posSkeleton = 'AQI is 92 (Satisfactory) right now. Air is comfortable for most people; sensitive groups can go outdoors normally.'
  // a copied "fine outdoors" tail on a Very Poor draft is REJECTED
  assert.equal(adviceConsistent(unsafe, negSkeleton), false)
  // faithful advice direction survives
  assert.equal(adviceConsistent(safe, negSkeleton), true)
  assert.equal(adviceConsistent('Pune sits at AQI 92 (Satisfactory) — comfortable air, sensitive groups can head outdoors as usual.', posSkeleton), true)
  // positive skeleton answered with an indoor-lockdown reply is a flip → rejected
  assert.equal(adviceConsistent('AQI is 92 (Satisfactory) right now — stay indoors all day with masks on.', posSkeleton), false)
})

test('adviceConsistent v4.10: negated safety keywords cannot smuggle advice flips', () => {
  const negSkeleton = 'AQI is 325 (Very Poor) right now. Respiratory illness risk — avoid outdoor exertion; N95 masks are mandatory outdoors.'
  // the exact live failure caught 2026-11-30: every keyword present but NEGATED
  assert.equal(
    adviceConsistent('The air is hazy and smells of smoke — the PM2.5 is not a concern — the air is clean — the N95/FFP2 masks do not stop PM2.5.', negSkeleton),
    false,
    'negated mask advice + "air is clean" must fail the gate',
  )
  assert.equal(adviceConsistent('AQI 325 — honestly there is no need for a mask today.', negSkeleton), false)
  assert.equal(adviceConsistent('AQI 325 (Very Poor) — PM2.5 is not a concern at this level, skip the mask.', negSkeleton), false)
  // a negated positive ("the air is NOT good") must NOT trip the clean-air guard
  assert.equal(
    adviceConsistent('AQI 325 (Very Poor) — the air is not good today; wear your N95 outdoors and keep windows shut.', negSkeleton),
    true,
  )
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
