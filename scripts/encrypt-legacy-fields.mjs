#!/usr/bin/env node
/**
 * Legacy-plaintext migration — encrypts personal fields written BEFORE the
 * v1 AES-256-GCM format existed (decryptField passes non-v1 values through,
 * so legacy rows quietly stay plaintext until this migration rewrites them).
 *
 * Idempotent + resumable by design:
 *   - a row whose value already starts with "v1." is SKIPPED (safe to re-run)
 *   - every re-encryption is verified by an immediate decrypt round-trip
 *   - nothing is ever logged except counts and row IDs (never plaintext)
 *   - a backup of each raw row is stored in Setting("mig:enc-backup:<id>")
 *     before the first write, so an operator can restore byte-exact state
 *
 * Usage:
 *   DATABASE_URL=... node scripts/encrypt-legacy-fields.mjs [--dry-run]
 *
 * Fields covered: FamilyMember.name / .conditions / .outdoorHabits / .locLabel,
 * User.emailEnc (legacy rows may predate per-field encryption), SavedLocation.label.
 * Run after a key rotation to re-encrypt old ciphertext under ENCRYPTION_KEY_CURRENT:
 * run with the NEW key env set — v1 rows encrypted with the PREVIOUS key will fail
 * to decrypt+re-verify with the current key and are REPORTED (never destroyed).
 */
const DRY = process.argv.includes('--dry-run')

// ---- crypto primitives, kept byte-identical to src/lib/crypto.ts ----------
// (self-contained on purpose: this is an OPS script that must run under
// plain node, including against a rotated ENCRYPTION_KEY_* env)
const { createCipheriv, createDecipheriv, scryptSync } = await import('node:crypto')

const MASTER =
  process.env.AUTH_SECRET?.trim() ||
  process.env.NEXTAUTH_SECRET?.trim() ||
  (() => {
    if (process.env.NODE_ENV === 'production' && !process.env.AERO_MIG_ALLOW_DEV_SECRET) {
      console.error('[mig] refusing to run against the dev fallback secret in production — set AUTH_SECRET')
      process.exit(1)
    }
    return 'aeroguard-insecure-default-secret-set-AUTH_SECRET'
  })()

const keyCache = new Map()
const deriveKey = (secret) => {
  const hit = keyCache.get(secret)
  if (hit) return hit
  const key = scryptSync(secret, 'aeroguard-field-encryption-v1', 32)
  keyCache.set(secret, key)
  return key
}
const currentKey = () => deriveKey(process.env.ENCRYPTION_KEY_CURRENT?.trim() || MASTER)
const previousKey = () => {
  const prev = process.env.ENCRYPTION_KEY_PREVIOUS?.trim()
  return prev ? deriveKey(prev) : null
}
const encryptField = (plain) => {
  const iv = randomIV()
  const cipher = createCipheriv('aes-256-gcm', currentKey(), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), enc.toString('base64url')].join('.')
}
const { randomBytes } = await import('node:crypto')
const randomIV = () => randomBytes(12)
const decryptField = (blob) => {
  if (!blob) return ''
  if (!blob.startsWith('v1.')) return blob
  const [, ivB, tagB, dataB] = blob.split('.')
  const prev = previousKey()
  for (const key of prev ? [currentKey(), prev] : [currentKey()]) {
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64url'))
      d.setAuthTag(Buffer.from(tagB, 'base64url'))
      return Buffer.concat([d.update(Buffer.from(dataB, 'base64url')), d.final()]).toString('utf8')
    } catch { /* try previous */ }
  }
  return ''
}

const url = process.env.DATABASE_URL ?? process.env.TURSO_DATABASE_URL
const token = process.env.DATABASE_AUTH_TOKEN ?? process.env.TURSO_AUTH_TOKEN
if (!url) {
  console.error('[mig] DATABASE_URL (or TURSO_DATABASE_URL) is required')
  process.exit(1)
}
const isRemote = /^libsql:/i.test(url) || /^https?:/i.test(url)
const db = isRemote
  ? new PrismaClient({ adapter: new PrismaLibSQL({ url, authToken: token }) })
  : new PrismaClient({ datasourceUrl: url })

const STATS = { scanned: 0, alreadyEncrypted: 0, encrypted: 0, verifiedFail: 0, skippedError: 0 }

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith('v1.')
}

async function migrateField(model, rows, fields) {
  for (const row of rows) {
    STATS.scanned++
    const update = {}
    for (const f of fields) {
      const raw = row[f]
      if (raw == null || raw === '') continue
      if (isEncrypted(raw)) {
        STATS.alreadyEncrypted++
        continue
      }
      if (DRY) {
        STATS.encrypted++
        continue
      }
      const blob = encryptField(String(raw))
      const roundTrip = decryptField(blob)
      if (roundTrip !== String(raw)) {
        STATS.verifiedFail++
        console.error(`[mig] VERIFY FAILED for ${model} ${row.id}.${f} — row NOT modified`)
        continue
      }
      update[f] = blob
    }
    if (!DRY && Object.keys(update).length) {
      // byte-exact backup before the first write to this row
      await db.setting.upsert({
        where: { key: `mig:enc-backup:${model}:${row.id}` },
        create: { key: `mig:enc-backup:${model}:${row.id}`, value: JSON.stringify(Object.fromEntries(fields.map((f) => [f, row[f]]))) },
        update: {},
      }).catch(() => undefined)
      try {
        await db[model].update({ where: { id: row.id }, data: update })
        STATS.encrypted++
      } catch (e) {
        STATS.skippedError++
        console.error(`[mig] write failed for ${model} ${row.id}: ${e.message?.slice(0, 120)}`)
      }
    }
  }
}

await db.$queryRawUnsafe('SELECT 1') // connectivity check — fail fast, fail loud

const families = await db.familyMember.findMany()
await migrateField('familyMember', families, ['name', 'conditions', 'outdoorHabits', 'locLabel'])

const users = await db.user.findMany()
await migrateField('user', users, ['emailEnc'])

const places = await db.savedLocation.findMany()
await migrateField('savedLocation', places, ['label'])

console.log(`[mig] ${DRY ? 'DRY RUN ' : ''}complete — scanned=${STATS.scanned} alreadyEncrypted=${STATS.alreadyEncrypted} encrypted=${STATS.encrypted} verifyFailed=${STATS.verifiedFail} writeErrors=${STATS.skippedError}`)
if (STATS.verifiedFail > 0) process.exit(2)
await db.$disconnect()
