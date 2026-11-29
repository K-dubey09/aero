/**
 * NEGATIVE-PATH API TESTS — authentication & access-control gates.
 *
 * Regression guards that lock in the fail-closed security behaviour of the
 * API routes: every test asserts what the code ACTUALLY does today (verified
 * against src/ at the time of writing), so a future edit that loosens a gate
 * breaks these tests loudly.
 *
 * Coverage here: login/register/password credential gates, anonymous access
 * to the protected CRUD routes, the cron Bearer gate, and the Telegram
 * webhook secret gate. Pure payload-validation negatives live in
 * api-negative-validation.test.ts.
 *
 * RUNNER NOTE (repo reality): this repo's unit suite runs on the node:test
 * runner via `tsx --test tests/unit/*.test.ts` (`npm test`) — there is no
 * vitest dependency in package.json and every existing test file uses
 * node:test. These files follow the same convention so `npm test` picks them
 * up as part of the canonical 336+ passing suite.
 *
 * DETERMINISM: no network, no real secrets. Each file pins DATABASE_URL to a
 * fresh throwaway SQLite file in /tmp BEFORE any src/ module is imported
 * (modules read the URL once at import), so tests never touch db/custom.db
 * and never depend on repository state. Limiter buckets are isolated with
 * unique x-forwarded-for IPs per test (memory tier, per test process).
 */
import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { NextRequest } from 'next/server'

/* ------------------------------------------------------------------ *
 * Environment pinning — MUST run before the first src/ import below.  *
 * ------------------------------------------------------------------ */
const AUTH_DB = `/tmp/aeroguard-negpath-auth-${process.pid}.db`
process.env.DATABASE_URL = `file:${AUTH_DB}`
for (const suffix of ['', '-journal', '-wal', '-shm']) {
  try { rmSync(`${AUTH_DB}${suffix}`, { force: true }) } catch { /* fresh tmp — nothing to clean */ }
}

/** NODE_ENV/CRON_SECRET are typed readonly in Next.js's ProcessEnv — tests need the runtime value. */
const ENV = process.env as { NODE_ENV?: string; CRON_SECRET?: string; TELEGRAM_BOT_TOKEN?: string }

/* Modules are resolved AFTER the env pinning above (dynamic imports — the
 * db client reads DATABASE_URL exactly once, at import time). */
let db: typeof import('../../src/lib/db')['db']
let signSession: typeof import('../../src/lib/crypto')['signSession']
let hashPassword: typeof import('../../src/lib/crypto')['hashPassword']
let lookupHash: typeof import('../../src/lib/crypto')['lookupHash']
let encryptField: typeof import('../../src/lib/crypto')['encryptField']
let login: typeof import('../../src/app/api/auth/login/route')
let register: typeof import('../../src/app/api/auth/register/route')
let passwordRoute: typeof import('../../src/app/api/auth/password/route')
let me: typeof import('../../src/app/api/auth/me/route')
let logout: typeof import('../../src/app/api/auth/logout/route')
let family: typeof import('../../src/app/api/family/route')
let channels: typeof import('../../src/app/api/channels/route')
let alerts: typeof import('../../src/app/api/alerts/route')
let locations: typeof import('../../src/app/api/locations/route')
let cronTick: typeof import('../../src/app/api/cron/tick/route')
let cronRefresh: typeof import('../../src/app/api/cron/refresh-aqi/route')
let cronPrefetch: typeof import('../../src/app/api/cron/prefetch/route')
let cronDigest: typeof import('../../src/app/api/cron/weekly-digest/route')
let cronAuthorized: typeof import('../../src/lib/cron-auth')['cronAuthorized']
let webhook: typeof import('../../src/app/api/telegram/webhook/route')
let telegramBot: typeof import('../../src/lib/telegram-bot')
let ensureSchema: typeof import('../../src/lib/db')['ensureSchema']

let seedUserId = ''
const SEED_EMAIL = 'negpath-auth@example.com'
const SEED_PASSWORD = 'correct-horse-42'

before(async () => {
  ;({ db } = await import('../../src/lib/db'))
  ;({ signSession, hashPassword, lookupHash, encryptField } = await import('../../src/lib/crypto'))
  ;({ cronAuthorized } = await import('../../src/lib/cron-auth'))
  telegramBot = await import('../../src/lib/telegram-bot')
  login = await import('../../src/app/api/auth/login/route')
  register = await import('../../src/app/api/auth/register/route')
  passwordRoute = await import('../../src/app/api/auth/password/route')
  me = await import('../../src/app/api/auth/me/route')
  logout = await import('../../src/app/api/auth/logout/route')
  family = await import('../../src/app/api/family/route')
  channels = await import('../../src/app/api/channels/route')
  alerts = await import('../../src/app/api/alerts/route')
  locations = await import('../../src/app/api/locations/route')
  cronTick = await import('../../src/app/api/cron/tick/route')
  cronRefresh = await import('../../src/app/api/cron/refresh-aqi/route')
  cronPrefetch = await import('../../src/app/api/cron/prefetch/route')
  cronDigest = await import('../../src/app/api/cron/weekly-digest/route')
  webhook = await import('../../src/app/api/telegram/webhook/route')

  ;({ ensureSchema } = await import('../../src/lib/db'))
  await ensureSchema()
  const seed = await db.user.create({
    data: {
      emailHash: lookupHash(SEED_EMAIL),
      emailEnc: encryptField(SEED_EMAIL),
      passwordHash: await hashPassword(SEED_PASSWORD),
      sessionVersion: 0,
    },
  })
  seedUserId = seed.id
})

/* ------------------------------------------------------------------ helpers */

let ipCounter = 0
/** Every limiter bucket is keyed by client IP — a fresh IP per test keeps the shared memory tier isolated. */
const freshIp = (): string => `10.231.${Math.floor(++ipCounter / 200) % 200}.${(ipCounter % 200) + 1}`

const post = (url: string, body: unknown, headers: Record<string, string> = {}): NextRequest =>
  new NextRequest(`http://localhost:3000${url}`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': freshIp(), ...headers },
  })

const get = (url: string, headers: Record<string, string> = {}): NextRequest =>
  new NextRequest(`http://localhost:3000${url}`, { headers: { 'x-forwarded-for': freshIp(), ...headers } })

const json = async (res: Response): Promise<Record<string, unknown>> => {
  try { return (await res.json()) as Record<string, unknown> } catch { return {} }
}

/** Valid signed session cookie for the seeded account (as the login route would issue). */
const seedCookie = (): string => `aeroguard_session=${signSession(seedUserId, undefined, 0)}`

const withEnv = async (patch: Record<string, string | undefined>, fn: () => unknown): Promise<void> => {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    await fn() // rejections MUST propagate — a swallowed error would make tests pass vacuously
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

/* ------------------------------------------------------------------ tests */

describe('POST /api/auth/login — credential gate', () => {
  it('rejects wrong credentials with 401 and issues NO session cookie', async () => {
    const res = await login.POST(post('/api/auth/login', { email: SEED_EMAIL, password: 'definitely-wrong-9' }))
    assert.equal(res.status, 401)
    const body = await json(res)
    assert.equal(body.error, 'Wrong email or password.')
    assert.equal(res.headers.get('set-cookie'), null, 'a failed login must never hand out a cookie')
  })

  it('missing fields land on the same 401 wrong-credentials path (reality: no dedicated 4xx validation)', async () => {
    const empty = await login.POST(post('/api/auth/login', {}))
    assert.equal(empty.status, 401, 'empty body behaves as "unknown credentials", never as 5xx/open')
    const noPassword = await login.POST(post('/api/auth/login', { email: SEED_EMAIL }))
    assert.equal(noPassword.status, 401, 'password-less login is a non-login')
  })

  it('malformed JSON is swallowed into the same 401 path (never 500, never open)', async () => {
    const res = await login.POST(post('/api/auth/login', '{definitely not json'))
    assert.equal(res.status, 401)
    const body = await json(res)
    assert.equal(body.error, 'Wrong email or password.')
  })

  it('caps a brute-force burst: the 9th login within the window is a 429 with Retry-After', async () => {
    const ip = freshIp()
    const attempt = (): Promise<Response> => login.POST(post('/api/auth/login', { email: 'nobody@example.com', password: 'x' }, { 'x-forwarded-for': ip }))
    const statuses: number[] = []
    for (let i = 0; i < 8; i++) statuses.push((await attempt()).status)
    assert.ok(statuses.every((s) => s === 401), 'the first 8 attempts answer 401 (unknown user)')
    const ninth = await attempt()
    assert.equal(ninth.status, 429, 'AUTH_LIMITS.login = 8 per 5 min — the burst must stop here')
    const body = await json(ninth)
    assert.match(String(body.error), /Too many attempts/)
    assert.ok(Number(ninth.headers.get('retry-after')) >= 1, 'Retry-After tells the client when to come back')
  })
})

describe('POST /api/auth/register — account creation gate', () => {
  it('rejects malformed emails with 400 before creating anything', async () => {
    for (const email of ['not-an-email', '', 'no-tld@localhost']) {
      const res = await register.POST(post('/api/auth/register', { email, password: 'long-enough-1' }))
      assert.equal(res.status, 400, `email "${email}" must be refused`)
      assert.equal((await json(res)).error, 'Please enter a valid email address.')
    }
  })

  it('rejects 7-char and 129-char passwords with 400 (8..128 enforced)', async () => {
    const short = await register.POST(post('/api/auth/register', { email: 'pw-boundary@example.com', password: 'short7!' }))
    assert.equal(short.status, 400)
    assert.equal((await json(short)).error, 'Password must be at least 8 characters.')
    const long = await register.POST(post('/api/auth/register', { email: 'pw-boundary@example.com', password: 'x'.repeat(129) }))
    assert.equal(long.status, 400, 'oversized passwords are rejected too')
  })

  it('duplicate registration is a 409 — the account is never re-issued or overwritten', async () => {
    const email = 'dup-check@example.com'
    const first = await register.POST(post('/api/auth/register', { email, password: 'long-enough-1' }))
    assert.equal(first.status, 201)
    assert.ok(first.headers.get('set-cookie')?.includes('aeroguard_session='), 'a successful register signs the session cookie')
    const second = await register.POST(post('/api/auth/register', { email, password: 'different-pass-1' }))
    assert.equal(second.status, 409)
    assert.equal((await json(second)).error, 'This email already has an account — please sign in.')
  })

  it('caps registration bursts: the 6th attempt within the window is a 429', async () => {
    const ip = freshIp()
    const email = 'register-burst@example.com'
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const res = await register.POST(post('/api/auth/register', { email, password: 'long-enough-1' }, { 'x-forwarded-for': ip }))
      statuses.push(res.status)
    }
    assert.equal(statuses[0], 201, 'the first registration succeeds')
    assert.equal(statuses[1], 409, 'repeats of a created email are duplicates, not new accounts')
    assert.equal(statuses[5], 429, 'AUTH_LIMITS.register = 5 per 5 min — the burst must stop here')
  })
})

describe('POST /api/auth/password — change gate', () => {
  it('refuses anonymous callers with 401 auth_required (body is never even read)', async () => {
    const res = await passwordRoute.POST(post('/api/auth/password', { currentPassword: 'x', newPassword: 'long-enough-2' }))
    assert.equal(res.status, 401)
    const body = await json(res)
    assert.equal(body.code, 'auth_required')
    assert.equal(body.error, 'Sign in first.')
  })

  it('with a session, a wrong CURRENT password is a 403 (re-auth required)', async () => {
    const res = await passwordRoute.POST(post('/api/auth/password', { currentPassword: 'not-the-password', newPassword: 'long-enough-2' }, { cookie: seedCookie() }))
    assert.equal(res.status, 403)
    assert.equal((await json(res)).error, 'Current password is incorrect.')
  })

  it('a 7-char NEW password is rejected with 400 even when the current one is correct', async () => {
    const res = await passwordRoute.POST(post('/api/auth/password', { currentPassword: SEED_PASSWORD, newPassword: 'short7!' }, { cookie: seedCookie() }))
    assert.equal(res.status, 400)
    assert.equal((await json(res)).error, 'New password must be at least 8 characters.')
  })
})

describe('session surface — GET /api/auth/me and POST /api/auth/logout', () => {
  it('no cookie answers 200 with an explicit null user (reality: this endpoint never 401s)', async () => {
    const res = await me.GET(get('/api/auth/me'))
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { user: null }, 'the client contract is "null user", not an error status')
  })

  it('a garbage/tampered cookie value is treated as signed-out (200, user null)', async () => {
    const res = await me.GET(get('/api/auth/me', { cookie: 'aeroguard_session=forged.token.value' }))
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { user: null })
  })

  it('unknown query params are ignored safely (cannot escalate the answer)', async () => {
    const res = await me.GET(get('/api/auth/me?bogus=1&role=admin&uid=victim'))
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { user: null })
  })

  it('logout clears the session cookie (Max-Age=0) and answers 200 ok', async () => {
    const res = await logout.POST()
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { ok: true })
    const cookie = res.headers.get('set-cookie') ?? ''
    assert.ok(cookie.includes('Max-Age=0'), 'the cookie must be actively expired, not just omitted')
    assert.ok(cookie.includes('HttpOnly'), 'the cleared cookie keeps the HttpOnly flag')
  })
})

describe('protected routes refuse anonymous callers (no cookie anywhere)', () => {
  it('/api/family: GET/POST/PUT/DELETE are all 401 auth_required — even with a malformed body', async () => {
    const got = await family.GET(get('/api/family'))
    assert.equal(got.status, 401)
    assert.equal((await json(got)).code, 'auth_required')

    const posted = await family.POST(post('/api/family', { name: 'Sneaky' }))
    assert.equal(posted.status, 401, 'session is checked BEFORE the body is parsed')

    const postedGarbage = await family.POST(post('/api/family', 'not json'))
    assert.equal(postedGarbage.status, 401, 'a malformed body cannot turn the auth check into a 400/500 shortcut')

    const put = await family.PUT(new NextRequest('http://localhost:3000/api/family', { method: 'PUT', body: JSON.stringify({ id: 'm1' }), headers: { 'content-type': 'application/json' } }))
    assert.equal(put.status, 401)
    const del = await family.DELETE(get('/api/family?id=m1'))
    assert.equal(del.status, 401)
  })

  it('/api/channels: GET/POST/DELETE are all 401', async () => {
    assert.equal((await channels.GET(get('/api/channels'))).status, 401)
    const posted = await channels.POST(post('/api/channels', { kind: 'telegram', target: '12345' }))
    assert.equal(posted.status, 401)
    assert.equal((await json(posted)).error, 'Sign in to manage alert channels')
    assert.equal((await channels.DELETE(get('/api/channels?id=x'))).status, 401)
  })

  it('/api/alerts: POST/DELETE are 401; GET stays public by design (VAPID key is not a secret)', async () => {
    const posted = await alerts.POST(post('/api/alerts', { endpoint: 'https://push.example/x', keys: { p256dh: 'k', auth: 'a' } }))
    assert.equal(posted.status, 401)
    assert.equal((await json(posted)).code, 'auth_required')
    assert.equal((await alerts.DELETE(get('/api/alerts?endpoint=https://push.example/x'))).status, 401)

    const got = await alerts.GET(get('/api/alerts'))
    assert.equal(got.status, 200, 'reality: the VAPID public key endpoint is intentionally anonymous')
    const body = await json(got)
    assert.ok(String(body.vapidPublicKey).length > 0)
    assert.equal(body.enabled, false, 'an anonymous caller is never "enabled"')
    assert.equal(body.devices, 0)
  })

  it('/api/locations: GET/POST/DELETE are all 401 auth_required', async () => {
    assert.equal((await locations.GET(get('/api/locations'))).status, 401)
    const posted = await locations.POST(post('/api/locations', { label: 'Home', lat: 28.6, lon: 77.2 }))
    assert.equal(posted.status, 401)
    assert.equal((await json(posted)).code, 'auth_required')
    assert.equal((await locations.DELETE(get('/api/locations?id=x'))).status, 401)
  })
})

describe('cron gate — Authorization: Bearer only, fail-closed', () => {
  /** Built INSIDE each test (never at describe-body time): describe bodies run eagerly, before the
   *  before() hook has resolved the dynamically imported route modules. */
  const cronRoutes = (): Array<[string, { GET: (req: NextRequest) => Promise<Response> }]> => [
    ['/api/cron/tick', cronTick],
    ['/api/cron/refresh-aqi', cronRefresh],
    ['/api/cron/prefetch', cronPrefetch],
    ['/api/cron/weekly-digest', cronDigest],
  ]

  it('all four cron routes reject anonymous pings with 401 when CRON_SECRET is configured', async () => {
    await withEnv({ CRON_SECRET: 'negpath-cron-secret' }, async () => {
      for (const [path, route] of cronRoutes()) {
        const res = await route.GET(get(path))
        assert.equal(res.status, 401, `${path} must refuse a headerless pinger`)
        const body = await json(res)
        assert.equal(body.error, 'Unauthorized')
        assert.match(String(body.reason), /invalid or missing bearer token/)
      }
    })
  })

  it('a wrong or case-shifted Bearer secret is a 401 on every cron route', async () => {
    await withEnv({ CRON_SECRET: 'negpath-cron-secret' }, async () => {
      for (const [path, route] of cronRoutes()) {
        const wrong = await route.GET(get(path, { authorization: 'Bearer negpath-cron-wrong' }))
        assert.equal(wrong.status, 401, `${path} must refuse a wrong secret`)
        const lower = await route.GET(get(path, { authorization: 'bearer negpath-cron-secret' }))
        assert.equal(lower.status, 401, `${path}: the scheme is case-sensitive ("bearer" is refused)`)
      }
    })
  })

  it('cron auth FAILS CLOSED in production when CRON_SECRET is missing (503, never open)', async () => {
    await withEnv({ CRON_SECRET: undefined, NODE_ENV: 'production' }, () => {
      const res = cronAuthorized(get('/api/cron/tick'))
      assert.equal(res.ok, false)
      assert.equal(res.status, 503, 'a misconfigured production deployment must close the endpoint, not open it')
      assert.match(res.reason, /fail closed in production/)
    })
  })

  it('outside production only, the ?key= dev escape honours the EXACT secret (query secrets never work in production)', async () => {
    await withEnv({ CRON_SECRET: 'dev-only-secret' }, () => {
      if (ENV.NODE_ENV === 'production') assert.fail('test environment must not run with NODE_ENV=production')
      const ok = cronAuthorized(get('/api/cron/tick?key=dev-only-secret'))
      assert.equal(ok.ok, true)
      assert.match(ok.reason, /query key \(dev only\)/)
      assert.equal(cronAuthorized(get('/api/cron/tick?key=wrong')).status, 401)
      assert.equal(cronAuthorized(get('/api/cron/tick?key=')).status, 401, 'an empty ?key= is not the secret')
    })
  })
})

describe('telegram webhook gate — X-Telegram-Bot-Api-Secret-Token', () => {
  const WEBHOOK_URL = 'http://localhost:3000/api/telegram/webhook'
  const postUpdate = (rawBody: string, headers: Record<string, string> = {}): Promise<Response> =>
    webhook.POST(new NextRequest(WEBHOOK_URL, { method: 'POST', body: rawBody, headers: { 'content-type': 'application/json', ...headers } }))

  it('with the bot unconfigured, POST answers 200 ok:false (reality: 200, not 4xx/5xx — no retry signal)', async () => {
    await withEnv({ TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_WEBHOOK_SECRET: undefined }, async () => {
      const res = await postUpdate('{}')
      assert.equal(res.status, 200)
      const body = await json(res)
      assert.equal(body.ok, false)
      assert.match(String(body.error), /TELEGRAM_BOT_TOKEN/)
    })
  })

  it('missing secret header → 401 invalid secret (an internet POST can never drive the bot)', async () => {
    await withEnv({ TELEGRAM_BOT_TOKEN: 'test-telegram-token', TELEGRAM_WEBHOOK_SECRET: undefined }, async () => {
      const res = await postUpdate('{}')
      assert.equal(res.status, 401)
      assert.equal((await json(res)).error, 'invalid secret')
    })
  })

  it('wrong secret token → 401 invalid secret', async () => {
    await withEnv({ TELEGRAM_BOT_TOKEN: 'test-telegram-token', TELEGRAM_WEBHOOK_SECRET: undefined }, async () => {
      const res = await postUpdate('{}', { 'x-telegram-bot-api-secret-token': 'attacker-guessed-this' })
      assert.equal(res.status, 401)
      assert.equal((await json(res)).error, 'invalid secret')
    })
  })

  it('CORRECT secret (the one auto-persisted in the Setting table) + malformed update body → graceful 200 {ok:false,invalid body}', async () => {
    await withEnv({ TELEGRAM_BOT_TOKEN: 'test-telegram-token', TELEGRAM_WEBHOOK_SECRET: undefined }, async () => {
      const row = await db.setting.findUnique({ where: { key: 'tg:webhook-secret' } })
      assert.ok(row, 'webhookSecretValue() generates + persists a secret when no env override exists')
      assert.ok(row.value, 'the persisted secret is non-empty')
      const res = await postUpdate('{not json', { 'x-telegram-bot-api-secret-token': row.value })
      assert.equal(res.status, 200, 'bad bodies must not trigger a Telegram retry storm')
      const body = await json(res)
      assert.equal(body.ok, false)
      assert.equal(body.error, 'invalid body')
    })
  })

  it('webhookSecretMatches fails CLOSED without verification material or on any mismatch', () => {
    assert.equal(telegramBot.webhookSecretMatches(null, 'anything'), false, 'no expected secret ⇒ nothing can authenticate (503 path upstream)')
    assert.equal(telegramBot.webhookSecretMatches('secret', null), false, 'missing header never matches')
    assert.equal(telegramBot.webhookSecretMatches('secret', ''), false)
    assert.equal(telegramBot.webhookSecretMatches('secret', 'longer-secret'), false, 'length mismatch is rejected up front')
    assert.equal(telegramBot.webhookSecretMatches('secret', 'secreT'), false)
    assert.equal(telegramBot.webhookSecretMatches('secret', 'secret'), true)
  })

  it('GET /api/telegram/webhook with the bot unconfigured is a safe 200 ops-status (no secrets leaked)', async () => {
    await withEnv({ TELEGRAM_BOT_TOKEN: undefined }, async () => {
      const res = await webhook.GET()
      assert.equal(res.status, 200)
      const body = await json(res)
      assert.equal(body.ok, true)
      assert.equal(body.token, false)
      assert.ok(!JSON.stringify(body).includes('secret-value'), 'the secret value itself must never appear in status output')
    })
  })
})
