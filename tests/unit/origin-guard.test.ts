import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sameOriginGuard } from '../../src/lib/origin-guard'

function req(headers: Record<string, string>, method = 'POST'): Request {
  return new Request('https://aeroguard.example/api/chat', { method, headers })
}

test('cross-site fetch metadata is blocked', () => {
  const res = sameOriginGuard(req({ 'sec-fetch-site': 'cross-site' }))
  assert.ok(res)
  assert.equal(res.status, 403)
})

test('same-origin request passes', () => {
  assert.equal(
    sameOriginGuard(req({ host: 'aeroguard.example', 'sec-fetch-site': 'same-origin', origin: 'https://aeroguard.example' })),
    null,
  )
})

test('mismatching Origin (foreign site calling from a browser) is blocked', () => {
  const res = sameOriginGuard(req({ origin: 'https://evil.example' }))
  assert.ok(res)
  assert.equal(res.status, 403)
})

test('x-forwarded-host is honoured for the origin comparison', () => {
  assert.equal(
    sameOriginGuard(req({ origin: 'https://h2-s-air-mitra-2026.vercel.app', 'x-forwarded-host': 'h2-s-air-mitra-2026.vercel.app' })),
    null,
  )
})

test('Origin without any host header (malformed proxy chain) is blocked', () => {
  const res = sameOriginGuard(req({ origin: 'https://aeroguard.example' }))
  assert.ok(res)
  assert.equal(res.status, 403)
})

test('GET with sec-fetch-site:none (address-bar probe) passes; POST is blocked', () => {
  assert.equal(sameOriginGuard(req({ 'sec-fetch-site': 'none' }, 'GET')), null)
  const res = sameOriginGuard(req({ 'sec-fetch-site': 'none' }, 'POST'))
  assert.ok(res)
  assert.equal(res.status, 403)
})

test('headerless requests (legacy clients) pass but still hit rate limits', () => {
  assert.equal(sameOriginGuard(req({})), null)
})
