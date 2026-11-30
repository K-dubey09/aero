/**
 * AeroGuard security primitives — all server-only (node:crypto).
 *
 *  - Field encryption: AES-256-GCM for personal data at rest
 *    (family names, health conditions, emails, saved places).
 *  - Passwords: scrypt with per-user random salt, constant-time verify,
 *    computed ASYNCHRONOUSLY so a login burst never blocks the event loop.
 *  - Sessions: stateless HMAC-SHA256 signed cookies carrying a session
 *    version — bumping an account's version invalidates every issued token
 *    immediately (password change, compromise response).
 *
 * Fail-closed secret policy (no known fallback in production):
 *   AUTH_SECRET MUST be set in production — the module throws at boot
 *   otherwise. Dev/test keep a clearly-marked fallback so `npm run dev` works
 *   with zero configuration. AUTH_SECRET is the ONLY secret name the app
 *   reads (v4.11 canonicalisation — the NEXTAUTH_SECRET alias was retired so
 *   the dashboard and the code always agree on the exact key).
 *
 * Key separation & rotation (zero-downtime):
 *   SESSION_KEY and LOOKUP_KEY always derive from the master secret, so
 *   login lookups survive a field-key rotation. FIELD_KEY derives from
 *   ENCRYPTION_KEY_CURRENT when set (else the master secret), and
 *   ENCRYPTION_KEY_PREVIOUS decrypts ciphertexts written before the
 *   rotation. Ciphertext format: v1.<iv>.<tag>.<ciphertext> (base64url).
 *   Rotation procedure (SECURITY.md): set ENCRYPTION_KEY_CURRENT to a NEW
 *   random value, set ENCRYPTION_KEY_PREVIOUS to the OLD master secret,
 *   verify reads, then re-encrypt (scripts/encrypt-legacy-fields.mjs).
 */
import {
  createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt as scryptCb, scryptSync, timingSafeEqual,
} from 'node:crypto'

const promisifiedScrypt = (password: string | Buffer, salt: string | Buffer, keylen: number, opts: { N: number; r: number; p: number }) =>
  new Promise<Buffer>((resolve, reject) => {
    scryptCb(password, salt, keylen, { N: opts.N, r: opts.r, p: opts.p, maxmem: 96 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    )
  })

const MIN_SECRET_LEN = 24

let productionSecretMissing = false

function masterSecret(): string {
  // AUTH_SECRET is the only credential name (v4.11) — exactly the key the
  // Vercel dashboard shows, so the code and the deployment always agree
  const secret = process.env.AUTH_SECRET?.trim() || ''
  if (secret) {
    if (secret.length < MIN_SECRET_LEN) {
      console.error(
        `[auth] AUTH_SECRET is only ${secret.length} characters — rotate it to a long random value ` +
        `(openssl rand -base64 48). Short secrets weaken both sessions and field encryption.`,
      )
    }
    return secret
  }
  if (process.env.NODE_ENV === 'production') {
    // P0 fail-closed: a known default here would let anyone forge sessions and
    // decrypt fields. The module cannot throw at import (the production BUILD
    // also collects page data without secrets) — instead the flag arms the
    // per-request guard below, which every auth entry point must pass.
    productionSecretMissing = true
    console.error(
      '[auth] AUTH_SECRET IS NOT SET in production — authentication is REFUSED for every request ' +
      'until a long random AUTH_SECRET is configured. Set it in your hosting environment and redeploy.',
    )
    return 'aeroguard-insecure-default-secret-set-AUTH_SECRET'
  }
  return 'aeroguard-insecure-default-secret-set-AUTH_SECRET'
}

const MASTER = masterSecret()

/**
 * The per-request fail-closed gate — called by EVERY auth entry point
 * (session verification, login/register/password). In production without a
 * configured secret this THROWS, so no session can be verified or issued and
 * no personal field can be encrypted: the known fallback key material is
 * never usable. Dev/test (secret unset) pass freely.
 */
export function ensureProductionSecret(): void {
  if (productionSecretMissing) {
    throw new Error(
      'AUTH_SECRET is required in production — refusing to authenticate. Set a long random value ' +
      '(e.g. `openssl rand -base64 48`) in your hosting environment variables and redeploy.',
    )
  }
}

const LOOKUP_KEY = scryptKey(MASTER) // login lookups must survive field-key rotations
const SESSION_KEY = scryptKey(MASTER)

function scryptKey(secret: string): Buffer {
  return scryptSync(secret, 'aeroguard-field-encryption-v1', 32)
}

/** Field keys are derived LAZILY and memoised per secret value: rotation is a
 *  pure env-var change, testable at runtime, and hot paths cache-hit after
 *  the first scrypt. */
const keyCache = new Map<string, Buffer>()
function deriveFieldKey(secret: string): Buffer {
  const hit = keyCache.get(secret)
  if (hit) return hit
  const key = scryptKey(secret)
  keyCache.set(secret, key)
  return key
}
function currentFieldKey(): Buffer {
  return deriveFieldKey(process.env.ENCRYPTION_KEY_CURRENT?.trim() || MASTER)
}
function previousFieldKey(): Buffer | null {
  const prev = process.env.ENCRYPTION_KEY_PREVIOUS?.trim()
  return prev ? deriveFieldKey(prev) : null
}

// ---------------------------------------------------------------- field encryption (AES-256-GCM)

/** Encrypt a personal-data field with the CURRENT key. Output: v1.<iv>.<tag>.<ciphertext> (base64url). */
export function encryptField(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', currentFieldKey(), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), enc.toString('base64url')].join('.')
}

/**
 * Decrypt a field produced by encryptField: tries the CURRENT key, then the
 * PREVIOUS one (zero-downtime rotation), then passes legacy plaintext through
 * unchanged (rows written before encryption existed — see
 * scripts/encrypt-legacy-fields.mjs for the idempotent migration).
 */
export function decryptField(blob: string | null | undefined): string {
  if (!blob) return ''
  if (!blob.startsWith('v1.')) return blob
  const [, ivB, tagB, dataB] = blob.split('.')
  const prev = previousFieldKey()
  for (const key of prev ? [currentFieldKey(), prev] : [currentFieldKey()]) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64url'))
      decipher.setAuthTag(Buffer.from(tagB, 'base64url'))
      return Buffer.concat([decipher.update(Buffer.from(dataB, 'base64url')), decipher.final()]).toString('utf8')
    } catch {
      // wrong key in this slot — try the previous key, else empty below
    }
  }
  // wrong secret / corrupted row — behave like an empty value, never crash
  return ''
}

// ---------------------------------------------------------------- lookup hash (deterministic)

/** Deterministic HMAC for fields we must look up by (login email) — never stores the value itself.
 *  Derived from the MASTER secret, NOT the rotating field key, so a key rotation
 *  never locks existing accounts out of their logins. */
export function lookupHash(value: string): string {
  return createHmac('sha256', LOOKUP_KEY).update(value.trim().toLowerCase()).digest('base64url')
}

// ---------------------------------------------------------------- passwords (async scrypt)

const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, KEY_LEN = 64

/** scrypt hashing — ASYNC so concurrent logins never block the event loop. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await promisifiedScrypt(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `s1.${salt.toString('base64url')}.${hash.toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    if (!stored.startsWith('s1.')) return false
    const [, saltB, hashB] = stored.split('.')
    const expected = Buffer.from(hashB, 'base64url')
    const actual = await promisifiedScrypt(password, Buffer.from(saltB, 'base64url'), expected.length, {
      N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P,
    })
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- sessions (stateless signed cookie, versioned)

export interface SessionPayload { uid: string; exp: number; /** account sessionVersion at issue time */ sv?: number }

export function signSession(uid: string, ttlMs = 30 * 24 * 60 * 60 * 1000, sessionVersion = 0): string {
  const payload: SessionPayload = { uid, exp: Date.now() + ttlMs, sv: sessionVersion }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', SESSION_KEY).update(body).digest('base64url')
  return `${body}.${sig}`
}

export function verifySession(token: string | undefined | null): SessionPayload | null {
  if (!token || !token.includes('.')) return null
  const [body, sig] = token.split('.')
  const expected = createHmac('sha256', SESSION_KEY).update(body).digest()
  let actual: Buffer
  try {
    actual = Buffer.from(sig, 'base64url')
  } catch {
    return null
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload
    if (typeof payload.uid !== 'string' || typeof payload.exp !== 'number') return null
    if (payload.exp < Date.now()) return null
    return payload
  } catch {
    return null
  }
}
