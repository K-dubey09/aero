/**
 * AeroGuard security primitives — all server-only (node:crypto).
 *
 *  - Field encryption: AES-256-GCM for personal data at rest
 *    (family names, health conditions, emails, saved places).
 *  - Passwords: scrypt with per-user random salt, constant-time verify.
 *  - Sessions: stateless HMAC-SHA256 signed cookies (work on any host,
 *    including serverless where a DB read per request would be wasteful).
 *
 * Key derivation: everything is derived from AUTH_SECRET (or NEXTAUTH_SECRET).
 * Set AUTH_SECRET in the hosting dashboard (Vercel: Settings → Environment
 * Variables) — sessions and encrypted data from a different secret become
 * unreadable, which is exactly the behaviour you want after a secret rotation.
 */
import {
  createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual,
} from 'node:crypto'

const SECRET =
  process.env.AUTH_SECRET ??
  process.env.NEXTAUTH_SECRET ??
  'aeroguard-insecure-default-secret-set-AUTH_SECRET'

if (!process.env.AUTH_SECRET && !process.env.NEXTAUTH_SECRET && process.env.NODE_ENV === 'production') {
  console.warn(
    '[auth] AUTH_SECRET is not set — falling back to a well-known default. ' +
    'Set a long random AUTH_SECRET in your hosting environment variables.',
  )
}

const FIELD_KEY = scryptSync(SECRET, 'aeroguard-field-encryption-v1', 32)
const SESSION_KEY = scryptSync(SECRET, 'aeroguard-session-signing-v1', 32)

// ---------------------------------------------------------------- field encryption (AES-256-GCM)

/** Encrypt a personal-data field. Output: v1.<iv>.<tag>.<ciphertext> (base64url). */
export function encryptField(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', FIELD_KEY, iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), enc.toString('base64url')].join('.')
}

/** Decrypt a field produced by encryptField. Legacy plaintext values pass through. */
export function decryptField(blob: string | null | undefined): string {
  if (!blob) return ''
  if (!blob.startsWith('v1.')) return blob
  try {
    const [, ivB, tagB, dataB] = blob.split('.')
    const decipher = createDecipheriv('aes-256-gcm', FIELD_KEY, Buffer.from(ivB, 'base64url'))
    decipher.setAuthTag(Buffer.from(tagB, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(dataB, 'base64url')), decipher.final()]).toString('utf8')
  } catch {
    // wrong secret / corrupted row — behave like an empty value, never crash
    return ''
  }
}

// ---------------------------------------------------------------- lookup hash (deterministic)

/** Deterministic HMAC for fields we must look up by (login email) — never stores the value itself. */
export function lookupHash(value: string): string {
  return createHmac('sha256', FIELD_KEY).update(value.trim().toLowerCase()).digest('base64url')
}

// ---------------------------------------------------------------- passwords (scrypt)

const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, KEY_LEN = 64

export function hashPassword(password: string): string {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `s1.${salt.toString('base64url')}.${hash.toString('base64url')}`
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    if (!stored.startsWith('s1.')) return false
    const [, saltB, hashB] = stored.split('.')
    const expected = Buffer.from(hashB, 'base64url')
    const actual = scryptSync(password, Buffer.from(saltB, 'base64url'), expected.length, {
      N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P,
    })
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- sessions (stateless signed cookie)

export interface SessionPayload { uid: string; exp: number }

export function signSession(uid: string, ttlMs = 30 * 24 * 60 * 60 * 1000): string {
  const payload: SessionPayload = { uid, exp: Date.now() + ttlMs }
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
