import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { cronAuthorized } from '../../src/lib/cron-auth'

/** NODE_ENV is typed readonly in Next.js's ProcessEnv — tests need the runtime value. */
const ENV = process.env as { NODE_ENV?: string; CRON_SECRET?: string; AUTH_SECRET?: string }
const setNodeEnv = (v: string | undefined) => { if (v === undefined) delete ENV.NODE_ENV; else ENV.NODE_ENV = v }

function reqWith(headers: Record<string, string> = {}, query = ''): NextRequest {
  return new NextRequest(`http://localhost:3000/api/cron/tick${query}`, { headers: new Headers(headers) })
}

test('cron auth FAILS CLOSED in production when CRON_SECRET is missing (503, never open)', () => {
  const prevSecret = ENV.CRON_SECRET
  const prevEnv = ENV.NODE_ENV
  delete ENV.CRON_SECRET
  setNodeEnv('production')
  try {
    const res = cronAuthorized(reqWith())
    assert.equal(res.ok, false)
    assert.equal(res.status, 503, 'missing secret in production must close the endpoint')
  } finally {
    if (prevSecret === undefined) delete ENV.CRON_SECRET
    else ENV.CRON_SECRET = prevSecret
    setNodeEnv(prevEnv)
  }
})

test('cron auth accepts the exact Bearer secret and rejects everything else', () => {
  const prev = ENV.CRON_SECRET
  const prevEnv = ENV.NODE_ENV
  ENV.CRON_SECRET = 's3cret-value'
  setNodeEnv('production') // the helper reads the runtime env per call
  try {
    assert.equal(cronAuthorized(reqWith({ authorization: 'Bearer s3cret-value' })).ok, true)
    assert.equal(cronAuthorized(reqWith({ authorization: 'Bearer s3cret-valuX' })).ok, false)
    assert.equal(cronAuthorized(reqWith({ authorization: 'Bearer ' })).ok, false)
    assert.equal(cronAuthorized(reqWith({ authorization: 'bearer s3cret-value' })).ok, false, 'scheme is case-sensitive (Telegram/Vercel send Bearer)')
    assert.equal(cronAuthorized(reqWith()).ok, false, 'anonymous callers are rejected')
    assert.equal(cronAuthorized(reqWith({}, '?key=s3cret-value')).status, 401, 'query-string secrets never apply in production')
  } finally {
    if (prev === undefined) delete ENV.CRON_SECRET
    else ENV.CRON_SECRET = prev
    setNodeEnv(prevEnv)
  }
})

test('cron auth in DEV keeps the historical ?key= escape and dev open mode', () => {
  const prevSecret = ENV.CRON_SECRET
  const prevEnv = ENV.NODE_ENV
  try {
    setNodeEnv(undefined)
    ENV.CRON_SECRET = 'dev-secret'
    assert.equal(cronAuthorized(reqWith({}, '?key=dev-secret')).ok, true, 'headerless pingers still work outside production')
    ENV.CRON_SECRET = ''
    assert.equal(cronAuthorized(reqWith()).ok, true, 'dev open mode when no secret is configured')
    assert.equal(cronAuthorized(reqWith()).status, 200)
  } finally {
    if (prevSecret === undefined) delete ENV.CRON_SECRET
    else ENV.CRON_SECRET = prevSecret
    setNodeEnv(prevEnv)
  }
})
