import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  detectLanguage,
  classifyIntent,
  nlpReply,
  isRewritableIntent,
  type NlpContext,
} from '../../src/lib/nlp-chat'

const CTX: NlpContext = {
  location: 'Ghaziabad, Uttar Pradesh',
  aqi: 342,
  category: 'Very Poor',
  dominant: 'PM2.5',
  trend: 'worsening (+8% vs past 6h)',
  bestWindow: 'Tomorrow 07:00–10:00',
  weather: '18°C, 62% RH, wind 4.2 km/h',
  dispersion: 'Calm wind is trapping pollutants near the surface',
  whoNote: 'PM2.5 at 11.4× WHO guideline',
  members: [
    { name: 'Aarav', ageGroup: 'child', conditions: 'asthma' },
    { name: 'Dadi', ageGroup: 'senior', conditions: 'none' },
  ],
}

test('detectLanguage: English, Hinglish and Devanagari', () => {
  assert.equal(detectLanguage('What is the AQI right now?'), 'en')
  assert.equal(detectLanguage('Aaj bahar jaana chahiye ya nahi?'), 'hinglish')
  assert.equal(detectLanguage('बाहर जाना ठीक है?'), 'hinglish')
  assert.equal(detectLanguage('kya haal hai bhai'), 'hinglish')
})

test('classifyIntent: core intents map correctly', () => {
  assert.equal(classifyIntent('Can my kids play outside today?'), 'family_kids')
  assert.equal(classifyIntent('Is the evening walk safe for my parents?'), 'family_kids')
  assert.equal(classifyIntent('Which mask actually works and when?'), 'mask')
  assert.equal(classifyIntent('How do I set up a clean room at home?'), 'indoor_purifier')
  assert.equal(classifyIntent("Explain today's air like I'm five"), 'explain_air')
  assert.equal(classifyIntent('What is PM2.5?'), 'definition')
  assert.equal(classifyIntent('Is it safe for my asthma patient?'), 'asthma_condition')
  assert.equal(classifyIntent('thanks a lot!'), 'thanks')
  assert.equal(classifyIntent('who are you?'), 'capabilities')
  assert.equal(classifyIntent('who will win the cricket match?'), 'off_topic')
})

test('classifyIntent: Hinglish works too', () => {
  assert.equal(classifyIntent('bacche bahar khel sakte hain kya?'), 'family_kids')
  assert.equal(classifyIntent('mask lagana chahiye?'), 'mask')
  assert.equal(classifyIntent('aaj AQI kitna hai?'), 'aqi_now')
})

test('classifyIntent: short follow-ups inherit the previous intent', () => {
  assert.equal(classifyIntent('and my daughter?', 'Can my kids play outside today?'), 'family_kids')
  assert.equal(classifyIntent('what about him?', 'Which mask actually works and when?'), 'mask')
})

test('nlpReply grounds answers in the live data block', () => {
  const reply = nlpReply([{ role: 'user', content: 'What is the AQI right now?' }], CTX)
  assert.match(reply, /342/)
  assert.match(reply, /Very Poor/i)
  assert.match(reply, /Ghaziabad/)
})

test('nlpReply: mask intent mentions N95 at severe levels', () => {
  const reply = nlpReply([{ role: 'user', content: 'Do I need a mask today?' }], CTX)
  assert.match(reply, /N95/)
})

test('nlpReply: family intent names the members', () => {
  const reply = nlpReply([{ role: 'user', content: 'Can my kids play outside today?' }], CTX)
  assert.match(reply, /Aarav/)
})

test('nlpReply: family intent without members ANSWERS the air question first, then nudges', () => {
  const reply = nlpReply([{ role: 'user', content: 'Can my kids play outside today?' }], { ...CTX, members: [] })
  // v4.4: the CPCB data must lead — a sign-in wall must never hide the answer
  assert.match(reply, /342/)
  assert.match(reply, /Very Poor/i)
  assert.match(reply, /children|kids/i)
  assert.match(reply, /Health tab|sign in|Sign in|profiles/i)
})

test('isRewritableIntent splits instant mechanics from SLM-composable data answers', () => {
  // tool confirmations + chat mechanics are NEVER model-rewritten
  for (const i of ['greeting', 'thanks', 'bye', 'capabilities', 'alerts_status', 'alerts_change', 'settings_help', 'engine_mode'] as const) {
    assert.equal(isRewritableIntent(i), false, i)
  }
  // off_topic goes to the SLM via the RAG knowledge path (no template)
  assert.equal(isRewritableIntent('off_topic'), false)
  // data + knowledge intents build a verified template the SLM composes from
  for (const i of ['aqi_now', 'explain_air', 'mask', 'outdoor_activity', 'family_kids', 'compare_cities', 'forecast_trend', 'aqi_scale', 'who_guideline'] as const) {
    assert.equal(isRewritableIntent(i), true, i)
  }
  assert.equal(isRewritableIntent(null), false)
})

test('nlpReply: Hinglish question gets a Hinglish answer', () => {
  const reply = nlpReply([{ role: 'user', content: 'aaj mask lagana chahiye kya?' }], CTX)
  assert.match(reply, /pehno|mask/i)
})

test('nlpReply: off-topic questions steer back to air quality', () => {
  const reply = nlpReply([{ role: 'user', content: 'tell me a joke about cricket' }], CTX)
  assert.match(reply, /air quality|air-related|specialize/i)
})

test('nlpReply: greetings are friendly and data-aware', () => {
  const reply = nlpReply([{ role: 'user', content: 'hello' }], CTX)
  assert.match(reply, /AERO/)
  assert.match(reply, /342/)
})

test('nlpReply: empty history returns empty string (route falls back to template)', () => {
  assert.equal(nlpReply([], CTX), '')
})

test('nlpReply: replies are deterministic per question', () => {
  const q = [{ role: 'user', content: 'Is the evening walk safe for my parents?' }]
  assert.equal(nlpReply(q, CTX), nlpReply(q, CTX))
})

test('nlpReply: no CJK or other non-target scripts leak into replies', () => {
  const questions = [
    'What is the AQI right now?',
    'Do I need a mask today?',
    'Can my kids play outside today?',
    'How do I set up a clean room?',
    'Should I travel by bike?',
    'Compare Delhi and Mumbai',
    'What about tomorrow?',
    'Do indoor plants help?',
    'Any tips for today?',
    'thank you',
    'hello',
    'who are you',
    'tell me a joke',
  ]
  for (const q of questions) {
    for (const lang of [undefined, { ...CTX, members: [] }]) {
      const reply = nlpReply([{ role: 'user', content: q }], lang ?? CTX)
      assert.doesNotMatch(reply, /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/, `CJK leaked for "${q}"`)
    }
  }
})

test('degraded context: never quotes "AQI 0" or "unknown" as a reading', () => {
  const empty: NlpContext = { location: 'Ghaziabad, Uttar Pradesh' }
  const questions = [
    "how's aqi here",
    'Aqi abhi kaisa hai',
    'what is the air quality',
    'kya mask pehnu',
    'should I go outside',
    'tips for today',
    'what about tomorrow',
  ]
  for (const q of questions) {
    const reply = nlpReply([{ role: 'user', content: q }], empty)
    assert.ok(reply.length > 0, `degraded reply missing for "${q}"`)
    assert.ok(!/AQI 0\b/.test(reply), `"AQI 0" leaked for "${q}": ${reply}`)
    assert.ok(!/category "unknown"/.test(reply), `unknown category leaked for "${q}": ${reply}`)
  }
})

test('degraded aqi_now answers honestly and points to a retry', () => {
  const reply = nlpReply([{ role: 'user', content: "How's aqi here" }], { location: 'Delhi (central)' })
  assert.match(reply, /Delhi \(central\)/)
  assert.match(reply, /minute|busy|can't reach/i)
})

test('"how\'s aqi here" classifies as aqi_now (regression: NLP intro dump)', () => {
  assert.equal(classifyIntent("How's aqi here"), 'aqi_now')
  assert.equal(classifyIntent('how is the air'), 'aqi_now')
  assert.equal(classifyIntent('whats the aqi'), 'aqi_now')
  assert.equal(classifyIntent('air quality here'), 'aqi_now')
  assert.equal(classifyIntent('smog kaisa hai'), 'aqi_now')
  assert.equal(classifyIntent('hawa kaisi hai'), 'aqi_now')
})

test('grounded context still quotes real numbers after the degraded-path change', () => {
  const reply = nlpReply([{ role: 'user', content: 'aqi abhi kaisa hai' }], CTX)
  assert.match(reply, /342/)
  assert.match(reply, /Very Poor/)
})

/* ------------------------------------------------------------ no-location honesty (v3.9.2) */

test('noLocation: "What\'s the aqi here" asks for /location instead of a fake network error', () => {
  const reply = nlpReply([{ role: 'user', content: "What's the aqi here" }], { noLocation: true })
  assert.match(reply, /\/location/i)
  assert.match(reply, /home area/i)
  assert.doesNotMatch(reply, /can'?t reach/i, 'must never fake a network failure when the location is simply unknown')
  assert.doesNotMatch(reply, /AQI 0/, 'never quote a placeholder number')
})

test('noLocation: Hinglish "aqi yahan kaisa hai" gets the Hinglish prompt', () => {
  const reply = nlpReply([{ role: 'user', content: 'Aqi yahan kaisa hai' }], { noLocation: true })
  assert.match(reply, /\/location/i)
  assert.match(reply, /home area|bata/i)
})

test('noLocation: greetings and identity questions still answer normally', () => {
  const greeting = nlpReply([{ role: 'user', content: 'hello' }], { noLocation: true })
  assert.doesNotMatch(greeting, /\/location/i)
  const who = nlpReply([{ role: 'user', content: 'who are you?' }], { noLocation: true })
  assert.doesNotMatch(who, /\/location/i)
})

test('degraded data (location known, feed down) keeps the honest fetch-failure line', () => {
  const reply = nlpReply([{ role: 'user', content: 'Aqi' }], { location: 'Ghaziabad, Uttar Pradesh' })
  assert.match(reply, /can'?t reach the live reading/i)
  assert.doesNotMatch(reply, /\/location/i)
})

/* ------------------------------------------------------------ v2 intents (breadth) */

test('classifyIntent: v2 intents map correctly', () => {
  assert.equal(classifyIntent('are my alerts on?'), 'alerts_status')
  assert.equal(classifyIntent('what is my current threshold?'), 'alerts_status')
  assert.equal(classifyIntent('remind me when the air gets bad'), 'alerts_change')
  assert.equal(classifyIntent('what commands do you have?'), 'settings_help')
  assert.equal(classifyIntent('which engine is answering me?'), 'engine_mode')
  assert.equal(classifyIntent('are you gemini or a bot?'), 'engine_mode')
  assert.equal(classifyIntent('what is the WHO guideline for PM2.5?'), 'who_guideline')
  assert.equal(classifyIntent('explain the AQI scale bands'), 'aqi_scale')
  assert.equal(classifyIntent('what is NO2 and why does it matter?'), 'pollutants_info')
  assert.equal(classifyIntent('will rain help clear the air?'), 'weather_impact')
  assert.equal(classifyIntent('what causes this pollution?'), 'sources_general')
  assert.equal(classifyIntent('is it safe to send kids to school today?'), 'school_day')
  assert.equal(classifyIntent('is the air safe during pregnancy?'), 'pregnancy')
  assert.equal(classifyIntent('good night, bye!'), 'bye')
})

test('classifyIntent: v2 Hinglish variants', () => {
  assert.equal(classifyIntent('alert on hai kya?'), 'alerts_status')
  assert.equal(classifyIntent('command kya kya hain'), 'settings_help')
  assert.equal(classifyIntent('iska matlab kya hai pm10?'), 'pollutants_info')
})

test('nlpReply: alerts_status reads the REAL settings from context', () => {
  const withAlerts: NlpContext = { ...CTX, alerts: { enabled: true, threshold: 200, home: 'Ghaziabad' }, surface: 'telegram' }
  const reply = nlpReply([{ role: 'user', content: 'are my alerts on?' }], withAlerts)
  assert.match(reply, /ON/i)
  assert.match(reply, /200/)
  assert.match(reply, /Ghaziabad/)
  const muted = nlpReply([{ role: 'user', content: 'are my alerts on?' }], { ...withAlerts, alerts: { enabled: false, threshold: 150, home: null } })
  assert.match(muted, /OFF/i)
})

test('nlpReply: engine_mode reflects the brain actually answering', () => {
  const reply = nlpReply([{ role: 'user', content: 'which brain is answering?' }], { ...CTX, brainMode: 'nlp' })
  assert.match(reply, /AERO Lite|NLP/i)
  const auto = nlpReply([{ role: 'user', content: 'which brain is answering?' }], { ...CTX, brainMode: 'auto' })
  assert.match(auto, /Auto|agent/i)
})

test('nlpReply: engine_mode surfaces the tools-off state honestly', () => {
  const reply = nlpReply([{ role: 'user', content: 'which engine are you using?' }], { ...CTX, brainMode: 'auto', toolsEnabled: false })
  assert.match(reply, /Tools are OFF|tools off/i)
})

test('nlpReply: WHO guideline and AQI scale answers are static and accurate', () => {
  const who = nlpReply([{ role: 'user', content: 'what is the WHO guideline for pm2.5?' }], {})
  assert.match(who, /15/)
  assert.match(who, /WHO/)
  const scale = nlpReply([{ role: 'user', content: 'explain the aqi scale' }], {})
  assert.match(scale, /0-500/)
  assert.match(scale, /Good 0-50|Good 0–50/)
})

test('nlpReply: weather, sources, school and pregnancy answers stay grounded and non-alarmist', () => {
  const rain = nlpReply([{ role: 'user', content: 'will rain help clear the air?' }], CTX)
  assert.match(rain, /rain|wash/i)
  const sources = nlpReply([{ role: 'user', content: 'what causes this pollution?' }], CTX)
  assert.match(sources, /vehicles|dust|industry/i)
  const school = nlpReply([{ role: 'user', content: 'is it safe to send kids to school today?' }], CTX)
  assert.match(school, /AQI 342|outdoor|indoor/i)
  const preg = nlpReply([{ role: 'user', content: 'any precautions during pregnancy?' }], CTX)
  assert.match(preg, /pregnancy|PM2.5/i)
})

test('nlpReply: settings_help lists the control-plane commands on Telegram', () => {
  const reply = nlpReply([{ role: 'user', content: 'what commands do you have?' }], { surface: 'telegram' })
  assert.match(reply, /\/mode/)
  assert.match(reply, /\/tools/)
  assert.match(reply, /\/settings/)
})

test('nlpReply: bye answers warmly without demanding data', () => {
  const reply = nlpReply([{ role: 'user', content: 'bye, good night' }], { noLocation: true })
  assert.ok(reply.length > 0)
  assert.doesNotMatch(reply, /\/location/i)
})
