/**
 * NLP tool bridge tests — the deterministic free-text → agent-tool planner
 * that keeps agentic features alive with ZERO AI quota (NLP mode on web and
 * Telegram). Pure functions only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nlpToolPlan, nlpToolConfirm, detectLanguage } from '../../src/lib/nlp-chat'

test('threshold plans fire on limit + number, clamped to the 30-480 band', () => {
  assert.equal(nlpToolPlan('set my alert limit to 150')?.tool, 'set_alert_threshold')
  assert.equal(nlpToolPlan('set my alert limit to 150')?.args.aqi, 150)
  assert.equal(nlpToolPlan('threshold 200 kar do')?.args.aqi, 200)
  assert.equal(nlpToolPlan('change my threshold to 310 please')?.args.aqi, 310)
  // out-of-band numbers are refused by the planner (the tool would clamp) —
  // no plan → the intent engine guides instead of guessing a write
  assert.equal(nlpToolPlan('set my limit to 9999'), null)
  // a limit ask without a number does NOT guess
  assert.equal(nlpToolPlan('raise my limit'), null)
})

test('alerts on/off plans for English and Hinglish', () => {
  assert.equal(nlpToolPlan('alerts off')?.tool, 'set_alerts_enabled')
  assert.equal(nlpToolPlan('alerts off')?.args.enabled, false)
  assert.equal(nlpToolPlan('notifications chalu karo')?.tool, 'set_alerts_enabled')
  assert.equal(nlpToolPlan('notifications chalu karo')?.args.enabled, true)
  assert.equal(nlpToolPlan('alert band kar do')?.args.enabled, false)
})

test('brain-mode plans recognise gemini, nlp and auto (aliases too)', () => {
  assert.equal(nlpToolPlan('switch to gemini mode')?.tool, 'set_brain_mode')
  assert.equal(nlpToolPlan('switch to gemini mode')?.args.mode, 'gemini')
  assert.equal(nlpToolPlan('nlp mode karo')?.args.mode, 'nlp')
  assert.equal(nlpToolPlan('use the ai agent')?.args.mode, 'gemini')
  assert.equal(nlpToolPlan('go offline mode')?.args.mode, 'nlp')
  assert.equal(nlpToolPlan('set hybrid mode')?.args.mode, 'auto')
  assert.equal(nlpToolPlan('back to normal mode')?.args.mode, 'auto')
})

test('tools switch plans both directions', () => {
  assert.equal(nlpToolPlan('tools off')?.tool, 'set_tools_enabled')
  assert.equal(nlpToolPlan('tools off')?.args.enabled, false)
  assert.equal(nlpToolPlan('enable agent access')?.tool, 'set_tools_enabled')
  assert.equal(nlpToolPlan('enable agent access')?.args.enabled, true)
  assert.equal(nlpToolPlan('agentic mode band karo')?.args.enabled, false)
})

test('home location plans capture the place after the connector', () => {
  const plan = nlpToolPlan('set my home to Noida')
  assert.equal(plan?.tool, 'set_home_location')
  assert.equal(plan?.args.place, 'Noida')
  const hindi = nlpToolPlan('location Delhi kar do')
  assert.equal(hindi?.args.place, 'Delhi')
  const multi = nlpToolPlan('change my home location to Crossing Republik')
  assert.equal(multi?.args.place, 'Crossing Republik')
  // real places have digits — "Noida Sector 62" must not break the extractor
  const sector = nlpToolPlan('set my home to Noida Sector 62')
  assert.equal(sector?.tool, 'set_home_location')
  assert.equal(sector?.args.place, 'Noida Sector 62')
})

test('reset memory plans on clear phrasing', () => {
  assert.equal(nlpToolPlan('reset our chat')?.tool, 'reset_memory')
  assert.equal(nlpToolPlan('forget everything')?.tool, 'reset_memory')
  assert.equal(nlpToolPlan('clear my history')?.tool, 'reset_memory')
  assert.equal(nlpToolPlan('reset the threshold'), null, '"reset" without a memory object must not fire reset_memory')
})

test('non-settings questions never produce a plan', () => {
  for (const q of [
    'what is the aqi in delhi',
    'should the kids play outside?',
    'kya mask pehnu',
    'compare Delhi and Mumbai',
    'forecast for tomorrow',
    'hello',
    '',
  ]) {
    assert.equal(nlpToolPlan(q), null, `unexpected plan for "${q}"`)
  }
})

test('slash commands are never planned (the command layer owns them)', () => {
  assert.equal(nlpToolPlan('/threshold 150'), null)
  assert.equal(nlpToolPlan('/alerts on'), null)
  assert.equal(nlpToolPlan('/mode nlp'), null)
})

test('confirmations read the REAL tool result — success, refusal and db-outage', () => {
  const threshold = nlpToolPlan('set my alert limit to 150')!
  assert.match(
    nlpToolConfirm(threshold, { ok: true, threshold: 150, persisted: true }, 'en', 'web'),
    /AQI 150/,
  )
  // the executor refused (guest session / unresolvable place) — honest error
  const refused = nlpToolConfirm(threshold, { ok: false, error: 'guest session — sign in to save alert settings' }, 'en', 'web')
  assert.match(refused, /could not apply/i)
  assert.match(refused, /guest session/)
  // db hiccup mid-write → applied but flagged as unsaved
  const unsaved = nlpToolConfirm(threshold, { ok: true, threshold: 150, persisted: false }, 'en', 'telegram')
  assert.match(unsaved, /could not be saved|try again/i)
})

test('confirmations mirror the user language (Hinglish)', () => {
  const alerts = nlpToolPlan('alerts on')!
  const hi = nlpToolConfirm(alerts, { ok: true, alertsEnabled: true }, 'hinglish', 'telegram')
  assert.match(hi, /ON|chalu/i)
  assert.equal(detectLanguage('alerts on kar do'), 'hinglish')
})

test('mode switch confirmations explain the chosen brain in one line', () => {
  const gemini = nlpToolPlan('switch to gemini')!
  assert.match(nlpToolConfirm(gemini, { ok: true, mode: 'gemini', persisted: true }, 'en', 'web'), /agent|Gemini/i)
  const nlp = nlpToolPlan('nlp mode')!
  const conf = nlpToolConfirm(nlp, { ok: true, mode: 'nlp', persisted: true }, 'en', 'telegram')
  assert.match(conf, /NLP/)
  assert.match(conf, /zero quota|offline/i)
})
