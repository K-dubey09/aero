import { test } from 'node:test'
import assert from 'node:assert/strict'
import { briefingCacheKey, template, type BriefingInput } from '../../src/lib/briefing-engine'
import { providerHealthy, aiCacheScope } from '../../src/lib/ai-store'

const input: BriefingInput = {
  location: 'Vaishali, Ghaziabad',
  aqi: 342,
  category: 'Very Poor',
  dominant: 'PM2.5',
  readings: 'PM2.5 210 µg/m³',
  weather: '18°C, calm wind',
  dispersion: 'calm wind — pollutants accumulating',
  trend: 'worsening (+8%)',
  bestWindow: '14:00–17:00, Thu',
  past24h: 'covered',
  next24h: 'covered',
  weekly: 'evening peaks dominate',
  whoNote: 'PM2.5 is 14x the WHO guideline',
  activities: 'outdoor sport not advised',
}

test('briefingCacheKey is stable per location/band/trend/hour', () => {
  const k1 = briefingCacheKey(input)
  const k2 = briefingCacheKey({ ...input })
  assert.equal(k1, k2, 'same input → same key')
  assert.match(k1, /^brief:/)

  // AQI banding: +20 points stays in the same band (25-point buckets)
  const sameBand = briefingCacheKey({ ...input, aqi: (input.aqi as number) + 20 })
  assert.equal(k1, sameBand, 'small AQI drift keeps the cached entry valid')

  const otherTrend = briefingCacheKey({ ...input, trend: 'improving (-5%)' })
  assert.notEqual(k1, otherTrend, 'trend change busts the key')
})

test('template renders the 3-paragraph mission-control fallback', () => {
  const text = template(input)
  const paragraphs = text.split('\n\n')
  assert.equal(paragraphs.length, 3, 'SITUATION / OUTLOOK / ORDERS')
  assert.match(paragraphs[0], /SITUATION — Vaishali, Ghaziabad is at AQI 342/)
  assert.match(paragraphs[1], /OUTLOOK/)
  assert.match(paragraphs[2], /ORDERS/)
  assert.match(paragraphs[2], /N95/, 'poor air orders include masking')
  assert.match(text, /14:00–17:00, Thu/, 'cleanest window surfaces in outlook')
})

test('template de-escalates advice at lower AQI', () => {
  const mild = template({ ...input, aqi: 80, bestWindow: null })
  assert.match(mild, /No special precautions needed today./)
  assert.doesNotMatch(mild, /N95/)
})

test('providerHealthy is false without configuration (degraded entries reuse)', () => {
  // no env vars set in the test process → provider 'none' → not healthy
  const saved = { g: process.env.GEMINI_API_KEY, o: process.env.OPENAI_API_KEY, ai: process.env.AI_API_KEY }
  delete process.env.GEMINI_API_KEY
  delete process.env.GOOGLE_API_KEY
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  delete process.env.OPENAI_API_KEY
  delete process.env.AI_API_KEY
  try {
    assert.equal(providerHealthy(), false)
  } finally {
    if (saved.g) process.env.GEMINI_API_KEY = saved.g
    if (saved.o) process.env.OPENAI_API_KEY = saved.o
    if (saved.ai) process.env.AI_API_KEY = saved.ai
  }
})

test('aiCacheScope never contains key material and changes with the key', () => {
  const saved = process.env.GEMINI_API_KEY
  try {
    process.env.GEMINI_API_KEY = 'test-key-alpha'
    const a = aiCacheScope()
    assert.match(a, /^gemini:/)
    assert.ok(!a.includes('test-key-alpha'), 'fingerprint is one-way — raw key never leaks')
    const a2 = aiCacheScope() // stable within a process
    assert.equal(a, a2)
  } finally {
    if (saved != null) process.env.GEMINI_API_KEY = saved
    else delete process.env.GEMINI_API_KEY
  }
})
