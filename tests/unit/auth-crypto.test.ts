import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decryptField, encryptField, hashPassword, lookupHash, signSession, verifyPassword, verifySession,
} from '../../src/lib/crypto'

test('password hash + verify roundtrip (async scrypt, event loop stays free)', async () => {
  const stored = await hashPassword('correct horse battery staple')
  assert.ok(stored.startsWith('s1.'), 'hash uses the s1 format')
  assert.equal(await verifyPassword('correct horse battery staple', stored), true)
})

test('wrong password is rejected (constant-time path)', async () => {
  const stored = await hashPassword('correct horse battery staple')
  assert.equal(await verifyPassword('wrong password', stored), false)
  assert.equal(await verifyPassword('', stored), false)
  assert.equal(await verifyPassword('correct horse battery staple', 'garbage'), false)
})

test('same password hashes differently (per-user salt)', async () => {
  const a = await hashPassword('hunter2hunter2')
  const b = await hashPassword('hunter2hunter2')
  assert.notEqual(a, b)
  assert.equal(await verifyPassword('hunter2hunter2', a), true)
  assert.equal(await verifyPassword('hunter2hunter2', b), true)
})

test('field encryption roundtrip keeps unicode + long values', () => {
  const values = ['Ramesh Kumar', 'मम्मा जी (मोहल्ला वाले)', 'a'.repeat(5000), 'x,y; "quotes" 🔒']
  for (const v of values) {
    const blob = encryptField(v)
    assert.ok(blob.startsWith('v1.'), 'ciphertext is versioned')
    assert.ok(!blob.includes(v), 'ciphertext must not contain the plaintext')
    assert.equal(decryptField(blob), v)
  }
})

test('encryption is non-deterministic (fresh IV per field)', () => {
  assert.notEqual(encryptField('same value'), encryptField('same value'))
})

test('decryptField fails soft: legacy plaintext passes through, garbage becomes empty', () => {
  assert.equal(decryptField('plain legacy value'), 'plain legacy value')
  assert.equal(decryptField('v1.notarealtag.notarealtag.notararealdata'), '')
  assert.equal(decryptField(''), '')
  assert.equal(decryptField(null), '')
  assert.equal(decryptField(undefined), '')
})

test('zero-downtime key rotation: PREVIOUS key still decrypts rows written before the rotation', () => {
  // 1. encrypt under the DEFAULT derivation (no ENCRYPTION_KEY_* env set)
  delete process.env.ENCRYPTION_KEY_CURRENT
  delete process.env.ENCRYPTION_KEY_PREVIOUS
  const beforeRotation = encryptField('asthma + morning walks')

  // 2. operator rotates EXACTLY as documented in SECURITY.md: a NEW current
  //    key, and the OLD master secret (whatever AUTH_SECRET resolved to —
  //    here the dev fallback) as ENCRYPTION_KEY_PREVIOUS
  const OLD_MASTER = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || 'aeroguard-insecure-default-secret-set-AUTH_SECRET'
  process.env.ENCRYPTION_KEY_CURRENT = 'rotation-test-current-key-0123456789abcdef'
  process.env.ENCRYPTION_KEY_PREVIOUS = OLD_MASTER
  const afterRotation = encryptField('written after rotation')

  // 3. rows encrypted BEFORE the rotation still read correctly (previous key)
  assert.equal(decryptField(beforeRotation), 'asthma + morning walks')
  // 4. rows encrypted AFTER the rotation read with the current key
  assert.equal(decryptField(afterRotation), 'written after rotation')
  // 5. new writes use the current key, not the previous one
  assert.equal(decryptField(encryptField('fresh row')), 'fresh row')

  delete process.env.ENCRYPTION_KEY_CURRENT
  delete process.env.ENCRYPTION_KEY_PREVIOUS
})

test('ciphertext written under key A cannot be decrypted with only key B (no silent cross-key reads)', () => {
  delete process.env.ENCRYPTION_KEY_CURRENT
  delete process.env.ENCRYPTION_KEY_PREVIOUS
  const masterEncrypted = encryptField('sealed under master')

  // rotate to a brand-new current key WITHOUT previous — the old row is unreadable (fail soft, empty)
  process.env.ENCRYPTION_KEY_CURRENT = 'another-rotation-key-0123456789abcdef'
  assert.equal(decryptField(masterEncrypted), '', 'unknown-key ciphertext must not leak')
  delete process.env.ENCRYPTION_KEY_CURRENT
  // restoring the default derivation reads it again
  assert.equal(decryptField(masterEncrypted), 'sealed under master')
})

test('session sign → verify returns the same user + session version', () => {
  const token = signSession('user_abc123')
  const payload = verifySession(token)
  assert.ok(payload, 'valid token verifies')
  assert.equal(payload!.uid, 'user_abc123')
  assert.ok(payload!.exp > Date.now(), 'expiry is in the future')

  const v3 = signSession('user_abc123', undefined, 3)
  assert.equal(verifySession(v3)!.sv, 3, 'session version rides in the token')
})

test('tampered session tokens are rejected', () => {
  const token = signSession('user_abc123')
  const [body, sig] = token.split('.')
  // signature forged for a different payload
  assert.equal(verifySession(`${Buffer.from(JSON.stringify({ uid: 'victim', exp: Date.now() + 99999 })).toString('base64url')}.${sig}`), null)
  // signature mangled
  assert.equal(verifySession(`${body}.${sig.slice(0, -2)}xx`), null)
  // body mangled
  assert.equal(verifySession(`${body.slice(0, -4)}xx.${sig}`), null)
  assert.equal(verifySession('not-a-token'), null)
  assert.equal(verifySession(''), null)
  assert.equal(verifySession(undefined), null)
})

test('expired sessions are rejected', () => {
  const token = signSession('user_abc123', -1) // already expired
  assert.equal(verifySession(token), null)
})

test('lookupHash is deterministic and case/whitespace-insensitive', () => {
  assert.equal(lookupHash('User@Example.com '), lookupHash('user@example.com'))
  assert.notEqual(lookupHash('a@example.com'), lookupHash('b@example.com'))
  assert.ok(!lookupHash('user@example.com').includes('@'))
})

test('lookupHash is STABLE across a field-key rotation (login lookups never break)', () => {
  delete process.env.ENCRYPTION_KEY_CURRENT
  delete process.env.ENCRYPTION_KEY_PREVIOUS
  const before = lookupHash('user@example.com')
  process.env.ENCRYPTION_KEY_CURRENT = 'rotation-test-current-key-0123456789abcdef'
  assert.equal(lookupHash('user@example.com'), before, 'lookup derives from the MASTER secret, not the rotating field key')
  delete process.env.ENCRYPTION_KEY_CURRENT
})
