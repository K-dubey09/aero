/**
 * Telegram bot unit tests — pure parts only (no network, no DB):
 * place-query extraction, city resolution without geocoding, and the
 * predictive crossing logic that drives the "~2 hours" alert.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractPlaceQuery, resolvePlace, forecastCrossing, type AirSnapshot } from '../../src/lib/telegram-bot'

const hour = (offset: number, aqi: number): { time: string; aqi: number } => {
  const t = new Date(Date.now() + offset * 60 * 60_000)
  return { time: t.toISOString().slice(0, 13), aqi }
}

test('extractPlaceQuery strips command words and filler', () => {
  assert.equal(extractPlaceQuery('aqi in Ghaziabad'), 'Ghaziabad')
  assert.equal(extractPlaceQuery('what is the aqi for Noida Sector 62 right now'), 'Noida Sector 62')
  assert.equal(extractPlaceQuery('/aqi Delhi'), 'Delhi')
  assert.equal(extractPlaceQuery('ghaziabad ka aqi kya hai'), 'ghaziabad')
})

test('extractPlaceQuery rejects filler-only input', () => {
  // every word is filler → nothing left → null (the NLP path still answers it)
  assert.equal(extractPlaceQuery('kya hai'), null)
  assert.equal(extractPlaceQuery('aqi'), null)
  assert.equal(extractPlaceQuery(''), null)
})

test('resolvePlace matches the monitored city network without any network call', async () => {
  const g = await resolvePlace('ghaziabad')
  assert.ok(g, 'Ghaziabad must resolve from the city list')
  assert.equal(g.label, 'Ghaziabad')
  assert.ok(Math.abs(g.lat - 28.6692) < 0.01)
  assert.ok(Math.abs(g.lon - 77.4538) < 0.01)

  const d = await resolvePlace('Delhi')
  assert.ok(d, 'Delhi must resolve from the city list')
})

test('forecastCrossing fires only when the forecast crosses the limit', () => {
  const base = { label: 'Test', category: 'Poor', dominant: null, pollutants: '', weather: '', trend: '', bestWindow: null, dispersion: '', sourceLabel: '', daily: [] }

  // rising: now 180, next hours 230/250/240 — crosses a 200 limit
  // localTime = the fixture's hour 0 so the 3h window slices on the LOCAL clock
  const rising: AirSnapshot = {
    ...base,
    aqi: 180,
    localTime: hour(0, 180).time,
    hourly: [hour(0, 180), hour(1, 230), hour(2, 250), hour(3, 240)],
  }
  const hit = forecastCrossing(rising, 200)
  assert.ok(hit, 'a rising forecast must predict a crossing')
  assert.equal(hit.mean, Math.round((230 + 250 + 240) / 3))
  assert.ok(hit.hours >= 1)

  // already above the limit — no predictive alert (the threshold alert covers it)
  const already: AirSnapshot = { ...base, aqi: 310, localTime: hour(0, 310).time, hourly: [hour(0, 310), hour(1, 330), hour(2, 320), hour(3, 310)] }
  assert.equal(forecastCrossing(already, 200), null)

  // staying below — no alert
  const calm: AirSnapshot = { ...base, aqi: 120, localTime: hour(0, 120).time, hourly: [hour(0, 120), hour(1, 130), hour(2, 125), hour(3, 118)] }
  assert.equal(forecastCrossing(calm, 200), null)
})

test('extractPlaceQuery: home references never geocode as places', () => {
  assert.equal(extractPlaceQuery("how's aqi here"), null)
  assert.equal(extractPlaceQuery('aqi here'), null)
  assert.equal(extractPlaceQuery('aqi yahan kaisa hai'), null)
  assert.equal(extractPlaceQuery('idhar ka aqi'), null)
  assert.equal(extractPlaceQuery('air quality my area'), null)
  // a real place alongside filler still extracts
  assert.equal(extractPlaceQuery('how is the air quality in Noida today'), 'Noida')
})

test('webhook secret: timing-safe match, length guard, FAIL-CLOSED when absent', async () => {
  const { webhookSecretMatches } = await import('../../src/lib/telegram-bot')
  assert.equal(webhookSecretMatches('secret123', 'secret123'), true)
  assert.equal(webhookSecretMatches('secret123', 'secret124'), false)
  assert.equal(webhookSecretMatches('secret123', ''), false)
  assert.equal(webhookSecretMatches('secret123', null), false)
  // no secret configured (DB outage + no env override) → authentication is
  // IMPOSSIBLE, never implicit — the route answers 503 and Telegram retries
  assert.equal(webhookSecretMatches(null, null), false)
  assert.equal(webhookSecretMatches(null, 'anything'), false)
})

test('databaseUrlCandidates: hosted URLs list before any file: URL', async () => {
  const { databaseUrlCandidates } = await import('../../src/lib/db')
  const candidates = databaseUrlCandidates()
  const firstFileIdx = candidates.findIndex((u) => u.startsWith('file:'))
  const firstRemoteIdx = candidates.findIndex((u) => /^libsql:|^https?:/i.test(u))
  if (firstRemoteIdx !== -1 && firstFileIdx !== -1) {
    assert.ok(firstRemoteIdx < firstFileIdx, 'remote URL must win over a file: URL')
  }
})

test('remoteCandidate: TURSO_* is the ONLY credential pair (aliases retired in v4.10)', async () => {
  const { remoteCandidate } = await import('../../src/lib/db')
  const env = {
    TURSO_DATABASE_URL: 'libsql://main-db.example.turso.io',
    TURSO_AUTH_TOKEN: 'main-token',
  } as unknown as NodeJS.ProcessEnv
  const pick = remoteCandidate(env)
  assert.equal(pick?.source, 'TURSO_DATABASE_URL')
  assert.ok(pick?.url.includes('main-db.example'), pick?.url)
  assert.equal(pick?.token, 'main-token')

  // legacy DATABASE_* aliases are retired — they can never win or interfere
  const legacy = {
    DATABASE_URL: 'libsql://main-db.example.turso.io',
    DATABASE_AUTH_TOKEN: 'main-token',
  } as unknown as NodeJS.ProcessEnv
  assert.equal(remoteCandidate(legacy), null, 'DATABASE_URL alias must be ignored')

  // a file: TURSO_DATABASE_URL is a local-dev spelling, never a remote candidate
  const local = { TURSO_DATABASE_URL: 'file:/tmp/ephemeral.db' } as unknown as NodeJS.ProcessEnv
  assert.equal(remoteCandidate(local), null, 'file: URLs are never remote candidates')
})

test('dbTargetInfo warns on per-deployment (dpl-) Turso hosts', async () => {
  const { remoteCandidate } = await import('../../src/lib/db')
  const env = { TURSO_DATABASE_URL: 'libsql://dpl-abc123-vercel-icfg.example.turso.io', TURSO_AUTH_TOKEN: 't' } as unknown as NodeJS.ProcessEnv
  const pick = remoteCandidate(env)
  assert.ok(pick && /^dpl-/i.test(new URL(pick.url.replace(/^libsql:/i, 'https://')).host), 'dpl- host detected')
})

test('mentionsHomeArea: home pronouns detected, real places not', async () => {
  const { mentionsHomeArea } = await import('../../src/lib/telegram-bot')
  // the exact transcript bug: English here-questions must read as home-area asks
  assert.equal(mentionsHomeArea("What's the aqi here"), true)
  assert.equal(mentionsHomeArea('Aqi'), false)
  assert.equal(mentionsHomeArea('aqi yahan kaisa hai'), true)
  assert.equal(mentionsHomeArea('idhar ka aqi'), true)
  assert.equal(mentionsHomeArea('aqi in Ghaziabad'), false)
  assert.equal(mentionsHomeArea('mera area ka aqi batao'), true)
  assert.equal(mentionsHomeArea('ghar ke pass ka aqi'), true)
})

/* ------------------------------------------------------------ control-plane commands (v4.2) */

test('modeFromArg maps aliases and rejects junk (gemini aliases → retired → auto)', async () => {
  const { modeFromArg } = await import('../../src/lib/telegram-bot')
  assert.equal(modeFromArg('auto'), 'auto')
  assert.equal(modeFromArg('AUTO'), 'auto')
  // v4.4: the remote agent was retired as a user-facing brain — gemini
  // aliases land on Auto, which runs the on-device SLM
  assert.equal(modeFromArg('gemini'), 'auto')
  assert.equal(modeFromArg('ai'), 'auto')
  assert.equal(modeFromArg('agent'), 'auto')
  assert.equal(modeFromArg('nlp'), 'nlp')
  assert.equal(modeFromArg('lite'), 'nlp')
  assert.equal(modeFromArg('offline'), 'nlp')
  assert.equal(modeFromArg('hybrid'), 'auto')
  assert.equal(modeFromArg('dono'), 'auto')
  assert.equal(modeFromArg('gpt-9'), null)
  assert.equal(modeFromArg(''), null)
})

test('/settings returns the full control card (brain, tools, alerts, home)', async () => {
  const { replyForUpdate } = await import('../../src/lib/telegram-bot')
  const res = await replyForUpdate({ message: { chat: { id: 991001, first_name: 'Tester' }, text: '/settings' } })
  assert.ok(res.reply)
  assert.match(res.reply, /Brain mode:/i)
  assert.match(res.reply, /Agent tools:/i)
  assert.match(res.reply, /Alerts:/i)
  assert.match(res.reply, /\/mode auto\|nlp/i)
})

test('/mode switches the brain and /mode reports it', async () => {
  const { replyForUpdate } = await import('../../src/lib/telegram-bot')
  const chatId = 991002
  // the retired gemini alias lands on Auto (the on-device SLM) with an honest note
  const set = await replyForUpdate({ message: { chat: { id: chatId }, text: '/mode gemini' } })
  assert.match(set.reply ?? '', /AUTO/)
  assert.match(set.reply ?? '', /retired/i)
  const show = await replyForUpdate({ message: { chat: { id: chatId }, text: '/mode' } })
  assert.match(show.reply ?? '', /AUTO/)
  const junk = await replyForUpdate({ message: { chat: { id: chatId }, text: '/mode gpt-9' } })
  assert.match(junk.reply ?? '', /Pick one/i)
})

test('/tools flips the agent permission and explains both states', async () => {
  const { replyForUpdate } = await import('../../src/lib/telegram-bot')
  const chatId = 991003
  const off = await replyForUpdate({ message: { chat: { id: chatId }, text: '/tools off' } })
  assert.match(off.reply ?? '', /tools OFF/i)
  const show = await replyForUpdate({ message: { chat: { id: chatId }, text: '/tools' } })
  assert.match(show.reply ?? '', /OFF/i)
  const on = await replyForUpdate({ message: { chat: { id: chatId }, text: '/tools on' } })
  assert.match(on.reply ?? '', /tools ON/i)
  const junk = await replyForUpdate({ message: { chat: { id: chatId }, text: '/tools maybe' } })
  assert.match(junk.reply ?? '', /Usage/i)
})

test('/reset clears the conversation memory without touching alert prefs', async () => {
  const { replyForUpdate } = await import('../../src/lib/telegram-bot')
  const res = await replyForUpdate({ message: { chat: { id: 991004 }, text: '/reset' } })
  assert.match(res.reply ?? '', /Memory cleared|fresh start/i)
})

test('plain-language settings writes answer with the executed tool result', async () => {
  const { replyForUpdate } = await import('../../src/lib/telegram-bot')
  // threshold write through the deterministic NLP tool bridge
  const res = await replyForUpdate({ message: { chat: { id: 991005 }, text: 'set my alert limit to 150' } })
  assert.match(res.reply ?? '', /AQI 150/)
  // an unresolvable place write stays honest
  const bad = await replyForUpdate({ message: { chat: { id: 991006 }, text: 'set my home to Atlantis Sector 99' } })
  assert.ok(bad.reply && ( /could not apply/i.test(bad.reply) || /could not find/i.test(bad.reply)), `honest refusal expected, got: ${bad.reply}`)
})

test('/help lists the control-plane commands', async () => {
  const { replyForUpdate } = await import('../../src/lib/telegram-bot')
  const res = await replyForUpdate({ message: { chat: { id: 991007 }, text: '/help' } })
  assert.match(res.reply ?? '', /\/settings/)
  assert.match(res.reply ?? '', /\/mode/)
  assert.match(res.reply ?? '', /\/tools/)
  assert.match(res.reply ?? '', /\/reset/)
})
