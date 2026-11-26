import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isAlertable,
  shouldAlert,
  alertText,
  base64UrlToUint8Array,
} from '../../src/lib/alerts'

test('isAlertable requires threshold AND coordinates', () => {
  assert.equal(isAlertable({ alertThreshold: 200, locLat: 28.6, locLon: 77.2 }), true)
  assert.equal(isAlertable({ alertThreshold: null, locLat: 28.6, locLon: 77.2 }), false)
  assert.equal(isAlertable({ alertThreshold: 200, locLat: null, locLon: 77.2 }), false)
  assert.equal(isAlertable({ alertThreshold: 200 }), false)
  assert.equal(isAlertable({ alertThreshold: Number.NaN, locLat: 1, locLon: 1 }), false)
})

test('shouldAlert fires on crossing and respects the anti-spam window', () => {
  const now = 1_000_000_000
  const sixHours = 6 * 60 * 60_000
  assert.equal(shouldAlert(220, 200, null, now), true, 'first crossing alerts')
  assert.equal(shouldAlert(199, 200, null, now), false, 'below threshold stays quiet')
  assert.equal(shouldAlert(350, 200, now - 1_000, now), false, 'recent alert suppresses re-fire')
  assert.equal(shouldAlert(350, 200, now - sixHours - 1, now), true, 'after the window it fires again')
  assert.equal(shouldAlert(Number.NaN, 200, null, now), false, 'invalid AQI never alerts')
})

test('alertText grades the advice by severity and names the place', () => {
  const severe = alertText('Aarav', 430, 200, 'Vaishali')
  assert.match(severe.title, /Aarav: AQI 430 crossed your 200 limit at Vaishali/)
  assert.match(severe.body, /Severe/)

  const moderate = alertText('Mom', 150, 120, null)
  assert.match(moderate.title, /Mom: AQI 150 crossed your 120 limit$/)
  assert.match(moderate.body, /Moderate/)
})

test('base64UrlToUint8Array decodes URL-safe base64 without padding', () => {
  const bytes = base64UrlToUint8Array('AQAB')
  assert.deepEqual([...bytes], [1, 0, 1])
  // 3 characters decode to 2 bytes: '_' = 63, '-' = 62, '8' = 60
  // → 111111 111110 111100 → bytes 11111111 11101111 (2 trailing bits dropped)
  const url = base64UrlToUint8Array('_-8')
  assert.equal(url.length, 2)
  assert.deepEqual([...url], [255, 239])
})
