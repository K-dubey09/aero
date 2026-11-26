import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decryptField, encryptField, hashPassword, lookupHash, signSession, verifyPassword, verifySession,
} from '../../src/lib/crypto'

test('password hash + verify roundtrip', () => {
  const stored = hashPassword('correct horse battery staple')
  assert.ok(stored.startsWith('s1.'), 'hash uses the s1 format')
  assert.equal(verifyPassword('correct horse battery staple', stored), true)
})

test('wrong password is rejected (constant-time path)', () => {
  const stored = hashPassword('correct horse battery staple')
  assert.equal(verifyPassword('wrong password', stored), false)
  assert.equal(verifyPassword('', stored), false)
  assert.equal(verifyPassword('correct horse battery staple', 'garbage'), false)
})

test('same password hashes differently (per-user salt)', () => {
  const a = hashPassword('hunter2hunter2')
  const b = hashPassword('hunter2hunter2')
  assert.notEqual(a, b)
  assert.equal(verifyPassword('hunter2hunter2', a), true)
  assert.equal(verifyPassword('hunter2hunter2', b), true)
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

test('session sign → verify returns the same user', () => {
  const token = signSession('user_abc123')
  const payload = verifySession(token)
  assert.ok(payload, 'valid token verifies')
  assert.equal(payload!.uid, 'user_abc123')
  assert.ok(payload!.exp > Date.now(), 'expiry is in the future')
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
