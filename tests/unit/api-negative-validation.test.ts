/**
 * NEGATIVE-PATH API TESTS — payload & input validation gates.
 *
 * Regression guards that lock in how the API routes reject hostile/broken
 * payloads: out-of-range coordinates, missing ids, wrong kinds, non-HTTPS
 * push endpoints, invalid settings patches, oversized strings, cross-site
 * callers and query-param injection attempts. Every test asserts the code's
 * ACTUAL behaviour (verified against src/ at the time of writing).
 *
 * Companion file: api-negative-auth.test.ts covers the authentication and
 * access-control gates (401/429/cron/telegram webhook).
 *
 * RUNNER NOTE (repo reality): this repo's unit suite runs on the node:test
 * runner via `tsx --test tests/unit/*.test.ts` (`npm test`) — there is no
 * vitest dependency in package.json and every existing test file uses
 * node:test. These files follow the same convention so `npm test` picks them
 * up as part of the canonical 336+ passing suite.
 *
 * DETERMINISM: no network. This file pins TURSO_DATABASE_URL to a fresh throwaway
 * SQLite file in /tmp BEFORE any src/ import (module import order matters),
 * seeds one account, and drives the protected routes through real signed
 * session cookies — so the validation branches that run AFTER auth are
 * exercised against the same code the deployment runs.
 */
import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { NextRequest } from 'next/server'

/* ------------------------------------------------------------------ *
 * Environment pinning — MUST run before the first src/ import below.  *
 * ------------------------------------------------------------------ */
const VAL_DB = `/tmp/aeroguard-negpath-val-${process.pid}.db`
process.env.TURSO_DATABASE_URL = `file:${VAL_DB}`
for (const suffix of ['', '-journal', '-wal', '-shm']) {
  try { rmSync(`${VAL_DB}${suffix}`, { force: true }) } catch { /* fresh tmp — nothing to clean */ }
}

/* Modules are resolved AFTER the env pinning above. */
let db: typeof import('../../src/lib/db')['db']
let signSession: typeof import('../../src/lib/crypto')['signSession']
let hashPassword: typeof import('../../src/lib/crypto')['hashPassword']
let lookupHash: typeof import('../../src/lib/crypto')['lookupHash']
let encryptField: typeof import('../../src/lib/crypto')['encryptField']
let locations: typeof import('../../src/app/api/locations/route')
let family: typeof import('../../src/app/api/family/route')
let channels: typeof import('../../src/app/api/channels/route')
let alerts: typeof import('../../src/app/api/alerts/route')
let settings: typeof import('../../src/app/api/settings/route')
let register: typeof import('../../src/app/api/auth/register/route')
let cronTick: typeof import('../../src/app/api/cron/tick/route')
let cronRefresh: typeof import('../../src/app/api/cron/refresh-aqi/route')
let cronPrefetch: typeof import('../../src/app/api/cron/prefetch/route')
let cronDigest: typeof import('../../src/app/api/cron/weekly-digest/route')
let login: typeof import('../../src/app/api/auth/login/route')
let passwordRoute: typeof import('../../src/app/api/auth/password/route')
let me: typeof import('../../src/app/api/auth/me/route')
let logout: typeof import('../../src/app/api/auth/logout/route')

let seedUserId = ''

before(async () => {
  ;({ db } = await import('../../src/lib/db'))
  const { ensureSchema } = await import('../../src/lib/db')
  ;({ signSession, hashPassword, lookupHash, encryptField } = await import('../../src/lib/crypto'))
  locations = await import('../../src/app/api/locations/route')
  family = await import('../../src/app/api/family/route')
  channels = await import('../../src/app/api/channels/route')
  alerts = await import('../../src/app/api/alerts/route')
  settings = await import('../../src/app/api/settings/route')
  register = await import('../../src/app/api/auth/register/route')
  cronTick = await import('../../src/app/api/cron/tick/route')
  cronRefresh = await import('../../src/app/api/cron/refresh-aqi/route')
  cronPrefetch = await import('../../src/app/api/cron/prefetch/route')
  cronDigest = await import('../../src/app/api/cron/weekly-digest/route')
  login = await import('../../src/app/api/auth/login/route')
  passwordRoute = await import('../../src/app/api/auth/password/route')
  me = await import('../../src/app/api/auth/me/route')
  logout = await import('../../src/app/api/auth/logout/route')

  await ensureSchema()
  const seed = await db.user.create({
    data: {
      emailHash: lookupHash('negpath-val@example.com'),
      emailEnc: encryptField('negpath-val@example.com'),
      passwordHash: await hashPassword('correct-horse-42'),
      sessionVersion: 0,
    },
  })
  seedUserId = seed.id
})

/* ------------------------------------------------------------------ helpers */

/** Valid signed session cookie for the seeded account — validation branches behind auth need a session. */
const cookie = (): string => `aeroguard_session=${signSession(seedUserId, undefined, 0)}`

const post = (url: string, body: unknown, headers: Record<string, string> = {}): NextRequest =>
  new NextRequest(`http://localhost:3000${url}`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  })

const json = async (res: Response): Promise<Record<string, unknown>> => {
  try { return (await res.json()) as Record<string, unknown> } catch { return {} }
}

/* ------------------------------------------------------------------ tests */

describe('coordinate validation — POST/DELETE /api/locations', () => {
  it('lat=999 is rejected with 400 "Invalid coordinates."', async () => {
    const res = await locations.POST(post('/api/locations', { label: 'Home', lat: 999, lon: 77.2 }, { cookie: cookie() }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'Invalid coordinates.')
  })

  it('the ±90/±180 bounds are enforced exactly: lat 91 and lon 181 are refused', async () => {
    const lat91 = await locations.POST(post('/api/locations', { label: 'X', lat: 91, lon: 0 }, { cookie: cookie() }))
    assert.equal(lat91.status, 400, 'lat just past the north pole must be refused')
    const lon181 = await locations.POST(post('/api/locations', { label: 'X', lat: 28.6, lon: 181 }, { cookie: cookie() }))
    assert.equal(lon181.status, 400, 'lon just past the antimeridian must be refused')
  })

  it('non-numeric and missing coordinates are rejected with 400 (never NaN-persisted)', async () => {
    const notANumber = await locations.POST(post('/api/locations', { label: 'X', lat: 'not-a-number', lon: 0 }, { cookie: cookie() }))
    assert.equal(notANumber.status, 400)
    const missing = await locations.POST(post('/api/locations', { label: 'X' }, { cookie: cookie() }))
    assert.equal(missing.status, 400)
  })

  it('DELETE without ?id= is a 400 "id is required"', async () => {
    const res = await locations.DELETE(new NextRequest('http://localhost:3000/api/locations', { headers: { cookie: cookie() } }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'id is required')
  })
})

describe('family member validation — /api/family', () => {
  it('POST without a usable name is a 400 "Name is required" (empty and whitespace-only)', async () => {
    const empty = await family.POST(post('/api/family', {}, { cookie: cookie() }))
    assert.equal(empty.status, 400)
    assert.equal((await json(empty)).error, 'Name is required')
    const blank = await family.POST(post('/api/family', { name: '   ' }, { cookie: cookie() }))
    assert.equal(blank.status, 400, 'a whitespace-only name is not a name')
  })

  it('a location LABEL with out-of-range coordinates is rejected 400 (lat=999 + label)', async () => {
    const res = await family.POST(post('/api/family', { name: 'Ravi', locLabel: 'Home', locLat: 999, locLon: 77 }, { cookie: cookie() }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'Member location needs valid coordinates (or clear it).')
  })

  it('PUT without id is 400; PUT of an unknown/non-owned id is 404 (ownership scope, never a leak)', async () => {
    const noId = await family.PUT(new NextRequest('http://localhost:3000/api/family', { method: 'PUT', body: JSON.stringify({ name: 'X' }), headers: { 'content-type': 'application/json', cookie: cookie() } }))
    assert.equal(noId.status, 400)
    assert.equal((await json(noId)).error, 'id is required')

    const unknown = await family.PUT(new NextRequest('http://localhost:3000/api/family', { method: 'PUT', body: JSON.stringify({ id: 'member-of-another-account', name: 'X' }), headers: { 'content-type': 'application/json', cookie: cookie() } }))
    assert.equal(unknown.status, 404, 'another account\'s member id is simply "not found"')
    assert.equal((await json(unknown)).error, 'Member not found')
  })

  it('DELETE without ?id= is a 400 "id is required"', async () => {
    const res = await family.DELETE(new NextRequest('http://localhost:3000/api/family', { headers: { cookie: cookie() } }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'id is required')
  })

  it('oversized names are silently TRUNCATED to 40 chars, not rejected (reality: slice, not validation)', async () => {
    const res = await family.POST(post('/api/family', { name: 'N'.repeat(100) }, { cookie: cookie() }))
    assert.equal(res.status, 201)
    const body = await json(res)
    const member = body.member as { id: string; name: string }
    assert.equal(member.name.length, 40, 'the stored/displayed name is capped at 40 characters')
    // cleanup so later suite-wide scoping assertions see a pristine account
    const removed = await family.DELETE(new NextRequest(`http://localhost:3000/api/family?id=${member.id}`, { headers: { cookie: cookie() } }))
    assert.equal(removed.status, 200)
    assert.equal((await json(removed)).ok, true)
  })
})

describe('alert channel validation — POST/DELETE /api/channels', () => {
  it('a kind other than "telegram" is rejected with 400 (kind is checked before target)', async () => {
    const res = await channels.POST(post('/api/channels', { kind: 'email', target: '12345' }, { cookie: cookie() }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'kind must be "telegram"')
  })

  it('an empty or oversized target (>64 chars) is rejected with 400', async () => {
    const empty = await channels.POST(post('/api/channels', { kind: 'telegram', target: '' }, { cookie: cookie() }))
    assert.equal(empty.status, 400)
    assert.equal((await json(empty)).error, 'Provide your numeric Telegram chat id')
    const oversized = await channels.POST(post('/api/channels', { kind: 'telegram', target: '9'.repeat(65) }, { cookie: cookie() }))
    assert.equal(oversized.status, 400, 'a 65-char "chat id" is not a chat id')
    assert.equal((await json(oversized)).error, 'Provide your numeric Telegram chat id')
  })

  it('DELETE without ?id= is a 400 "id required"', async () => {
    const res = await channels.DELETE(new NextRequest('http://localhost:3000/api/channels', { headers: { cookie: cookie() } }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'id required')
  })
})

describe('push subscription validation — POST/DELETE /api/alerts', () => {
  it('a non-HTTPS endpoint is rejected with 400 "Invalid push subscription payload"', async () => {
    const res = await alerts.POST(post('/api/alerts', { endpoint: 'http://insecure.example/push', keys: { p256dh: 'k', auth: 'a' } }, { cookie: cookie() }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'Invalid push subscription payload')
  })

  it('missing p256dh/auth keys are rejected with 400 — a half-baked subscription is never stored', async () => {
    const noKeys = await alerts.POST(post('/api/alerts', { endpoint: 'https://push.example/x' }, { cookie: cookie() }))
    assert.equal(noKeys.status, 400)
    const halfKeys = await alerts.POST(post('/api/alerts', { endpoint: 'https://push.example/x', keys: { p256dh: 'k' } }, { cookie: cookie() }))
    assert.equal(halfKeys.status, 400, 'keys.auth is required too')
  })

  it('DELETE without ?endpoint= is a 400 "endpoint is required"', async () => {
    const res = await alerts.DELETE(new NextRequest('http://localhost:3000/api/alerts', { headers: { cookie: cookie() } }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'endpoint is required')
  })
})

describe('agent settings control plane — POST /api/settings (sameOriginGuard + patch validation)', () => {
  const SETTINGS_URL = 'http://localhost:3000/api/settings'

  it('malformed JSON is a 400 "Invalid request body"', async () => {
    const res = await settings.POST(post('/api/settings', 'not json'))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'Invalid request body')
  })

  it('an empty patch, unknown brainMode or invalid toolsEnabled all yield 400 "Nothing to change"', async () => {
    const empty = await settings.POST(post('/api/settings', {}))
    assert.equal(empty.status, 400)
    assert.match(String((await json(empty)).error), /Nothing to change/)

    const bogusMode = await settings.POST(post('/api/settings', { brainMode: 'root' }))
    assert.equal(bogusMode.status, 400, 'unknown modes are dropped by validSettingsPatch, leaving nothing to apply')

    const bogusTools = await settings.POST(post('/api/settings', { toolsEnabled: 'maybe' }))
    assert.equal(bogusTools.status, 400, 'non-boolean-ish tools values are dropped too')
  })

  it('cross-site fetch metadata is refused 403 BEFORE the body is even parsed', async () => {
    const crossSite = await settings.POST(new NextRequest(SETTINGS_URL, { method: 'POST', body: 'not json', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } }))
    assert.equal(crossSite.status, 403, 'the origin guard wins over the 400 body check')
    assert.equal((await json(crossSite)).error, 'This endpoint can only be used from the AeroGuard app.')
    const unsafeUrl = await settings.POST(new NextRequest(SETTINGS_URL, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'unsafe-url' } }))
    assert.equal(unsafeUrl.status, 403, 'unsafe-url metadata is blocked the same way')
  })

  it('a foreign Origin is refused 403 (with or without a usable host header)', async () => {
    const foreign = await settings.POST(new NextRequest(SETTINGS_URL, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: 'https://evil.example', host: 'localhost:3000' } }))
    assert.equal(foreign.status, 403)
    const noHost = await settings.POST(new NextRequest(SETTINGS_URL, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: 'https://localhost:3000' } }))
    assert.equal(noHost.status, 403, 'an Origin with no matching host header is unprovable — blocked')
  })

  it('a valid patch still passes (anchor: the 400s above are shape-specific, not a broken route)', async () => {
    const res = await settings.POST(post('/api/settings', { brainMode: 'nlp', toolsEnabled: false }))
    assert.equal(res.status, 200)
    const body = await json(res)
    assert.equal(body.ok, true)
    assert.equal(body.brainMode, 'nlp')
    assert.equal(body.toolsEnabled, false)
  })
})

describe('unknown query parameters are ignored safely (no param-driven escalation)', () => {
  it('family GET stays scoped: ?admin=1&debug=1 cannot widen or bypass the owner filter', async () => {
    const res = await family.GET(new NextRequest('http://localhost:3000/api/family?admin=1&debug=1', { headers: { cookie: cookie() } }))
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { members: [] }, 'params cannot inject filters — the query is owner-scoped regardless')
  })

  it('query params cannot substitute for authentication', async () => {
    const res = await channels.GET(new NextRequest('http://localhost:3000/api/channels?bypass=1&key=please', { headers: { cookie: '' } }))
    assert.equal(res.status, 401, 'a ?key= style query param on a session route does nothing')
    assert.equal((await json(res)).error, 'Sign in to manage alert channels')
  })
})

describe('oversized string payloads', () => {
  it('register rejects a 121+-char email with 400 (email length cap 120)', async () => {
    const res = await register.POST(post('/api/auth/register', { email: `${'a'.repeat(118)}@e.co`, password: 'long-enough-1' }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'Please enter a valid email address.')
  })

  it('channels rejects a 65-char target with 400 (target cap 64)', async () => {
    const res = await channels.POST(post('/api/channels', { kind: 'telegram', target: '8'.repeat(65) }, { cookie: cookie() }))
    assert.equal(res.status, 400)
  })
})

describe('HTTP method surface — the export shape that makes Next answer 405', () => {
  /** Read the route modules INSIDE the test: describe bodies run eagerly, before the
   *  before() hook has resolved the dynamically imported route modules. */
  it('the four cron routes export ONLY GET — no stray POST/PATCH handler a pinger could hit', () => {
    const getOnly: Array<[string, Record<string, unknown>]> = [
      ['/api/cron/tick', cronTick],
      ['/api/cron/refresh-aqi', cronRefresh],
      ['/api/cron/prefetch', cronPrefetch],
      ['/api/cron/weekly-digest', cronDigest],
    ]
    for (const [path, mod] of getOnly) {
      assert.equal(typeof mod.GET, 'function', `${path} must serve GET`)
      assert.equal(mod.POST, undefined, `${path} must NOT serve POST (Next answers 405 today; a new export would silently open it)`)
      assert.equal(mod.PATCH, undefined, `${path} must NOT serve PATCH`)
      assert.equal(mod.PUT, undefined, `${path} must NOT serve PUT`)
      assert.equal(mod.DELETE, undefined, `${path} must NOT serve DELETE`)
    }
  })

  it('auth routes expose exactly their intended verb (credentials are POST-only; me is GET-only; logout is POST-only)', () => {
    // module TYPES only declare the verbs they export — read through a record
    // shape so the absence of the opposite verb is exactly what we assert
    const credentialRoutes = [login, register, passwordRoute, logout] as Array<Record<string, unknown>>
    for (const mod of credentialRoutes) {
      assert.equal(mod.GET, undefined, 'credential endpoints must never answer GET (no link-referenced side effects)')
    }
    assert.equal((me as Record<string, unknown>).POST, undefined, 'GET /api/auth/me must never gain a POST twin that mutates state')
    assert.equal((login as Record<string, unknown>).GET, undefined)
    assert.equal((logout as Record<string, unknown>).GET, undefined)
  })
})
