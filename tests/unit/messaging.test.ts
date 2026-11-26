import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatChannelMessage,
  telegramEnvConfigured,
  whatsappEnvConfigured,
  hasChannelTargets,
  deliverToChannels,
  type ChannelTarget,
} from '../../src/lib/messaging'

beforeEach(() => {
  delete process.env.TELEGRAM_BOT_TOKEN
  delete process.env.TELEGRAM_CHAT_ID
  delete process.env.WHATSAPP_TOKEN
  delete process.env.WHATSAPP_PHONE_NUMBER_ID
  delete process.env.WHATSAPP_RECIPIENT
})

test('formatChannelMessage is plain text with a signature', () => {
  const m = formatChannelMessage('Title here', 'Body here')
  assert.match(m, /^Title here\nBody here\n\n— AeroGuard/)
  assert.doesNotMatch(m, /\*\*/)
})

test('env gating reports exactly what is configured', () => {
  assert.equal(telegramEnvConfigured(), false)
  process.env.TELEGRAM_BOT_TOKEN = 't'
  assert.equal(telegramEnvConfigured(), false, 'token alone is not enough')
  process.env.TELEGRAM_CHAT_ID = 'c'
  assert.equal(telegramEnvConfigured(), true)
  assert.equal(whatsappEnvConfigured(), false)
  process.env.WHATSAPP_TOKEN = 't'
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'p'
  assert.equal(whatsappEnvConfigured(), true)
})

test('hasChannelTargets mirrors the account channel list', () => {
  assert.equal(hasChannelTargets([]), false)
  const t: ChannelTarget[] = [{ kind: 'telegram', target: '42' }]
  assert.equal(hasChannelTargets(t), true)
})

test('deliverToChannels without credentials reports, never throws', async () => {
  const results = await deliverToChannels('T', 'B', [{ kind: 'telegram', target: '42' }])
  assert.equal(results.length, 1)
  assert.equal(results[0].ok, false)
  assert.match(results[0].detail ?? '', /TELEGRAM_BOT_TOKEN missing/)
})

test('deliverToChannels dedupes identical env + account targets', async () => {
  process.env.TELEGRAM_BOT_TOKEN = 'tok'
  process.env.TELEGRAM_CHAT_ID = '42'
  const results = await deliverToChannels('T', 'B', [{ kind: 'telegram', target: '42' }])
  // env chat 42 + account chat 42 are the same destination → one send
  assert.equal(results.length, 1)
})
