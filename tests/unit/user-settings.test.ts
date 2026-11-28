/**
 * Agent control-plane settings unit tests — pure parts only (no DB):
 * normalizeAgentSettings (untrusted payload → safe settings), validSettingsPatch
 * (API validation) and describeSettings (human lines).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_AGENT_SETTINGS,
  normalizeAgentSettings,
  validSettingsPatch,
  describeSettings,
} from '../../src/lib/user-settings'

test('normalizeAgentSettings: defaults when nothing (or junk) is given', () => {
  assert.deepEqual(normalizeAgentSettings(undefined), DEFAULT_AGENT_SETTINGS)
  assert.deepEqual(normalizeAgentSettings(null), DEFAULT_AGENT_SETTINGS)
  assert.deepEqual(normalizeAgentSettings('not an object'), DEFAULT_AGENT_SETTINGS)
  assert.deepEqual(normalizeAgentSettings({}), DEFAULT_AGENT_SETTINGS)
})

test('normalizeAgentSettings: accepts the brain modes in any case; gemini migrates to auto', () => {
  // v4.4: the remote agent is retired as a user-facing brain — stored legacy
  // 'gemini' rows migrate to the on-device SLM instead of ever serving it
  assert.equal(normalizeAgentSettings({ brainMode: 'gemini' }).brainMode, 'auto')
  assert.equal(normalizeAgentSettings({ brainMode: 'NLP' }).brainMode, 'nlp')
  assert.equal(normalizeAgentSettings({ brainMode: ' AUTO ' }).brainMode, 'auto')
})

test('normalizeAgentSettings: unknown modes fall back to auto, never throw', () => {
  assert.equal(normalizeAgentSettings({ brainMode: 'gpt-5' }).brainMode, 'auto')
  assert.equal(normalizeAgentSettings({ brainMode: 42 }).brainMode, 'auto')
  assert.equal(normalizeAgentSettings({ brainMode: {} }).brainMode, 'auto')
})

test('normalizeAgentSettings: tools switch coerces booleans, strings and numbers', () => {
  assert.equal(normalizeAgentSettings({ toolsEnabled: false }).toolsEnabled, false)
  assert.equal(normalizeAgentSettings({ toolsEnabled: 'false' }).toolsEnabled, false)
  assert.equal(normalizeAgentSettings({ toolsEnabled: 0 }).toolsEnabled, false)
  assert.equal(normalizeAgentSettings({ toolsEnabled: 'on' }).toolsEnabled, true)
  assert.equal(normalizeAgentSettings({ toolsEnabled: 1 }).toolsEnabled, true)
  assert.equal(normalizeAgentSettings({ toolsEnabled: 'junk' }).toolsEnabled, true) // default stays
})

test('validSettingsPatch: keeps only well-typed fields', () => {
  assert.deepEqual(validSettingsPatch({ brainMode: 'nlp', toolsEnabled: false }), { brainMode: 'nlp', toolsEnabled: false })
  // a legacy 'gemini' request maps to 'auto' — no surface can steer replies
  // back to the remote agent
  assert.deepEqual(validSettingsPatch({ brainMode: 'gemini' }), { brainMode: 'auto' })
  assert.deepEqual(validSettingsPatch({ toolsEnabled: 'off' }), { toolsEnabled: false })
})

test('validSettingsPatch: rejects garbage modes and values with an empty patch', () => {
  assert.deepEqual(validSettingsPatch({ brainMode: 'hal9000' }), {})
  assert.deepEqual(validSettingsPatch({ toolsEnabled: 'maybe' }), {})
  assert.deepEqual(validSettingsPatch({ other: true }), {})
  assert.deepEqual(validSettingsPatch(null), {})
  assert.deepEqual(validSettingsPatch('nope'), {})
})

test('describeSettings: states the mode and the tools permission plainly', () => {
  const on = describeSettings({ brainMode: 'auto', toolsEnabled: true })
  assert.equal(on.length, 2)
  assert.match(on[0], /Auto/)
  assert.match(on[1], /ON/)

  const off = describeSettings({ brainMode: 'nlp', toolsEnabled: false })
  assert.match(off[0], /NLP/)
  assert.match(off[1], /OFF/)
})
