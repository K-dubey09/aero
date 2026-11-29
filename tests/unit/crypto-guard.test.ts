/**
 * AUTH_SECRET fail-closed guard — the flag is set at MODULE INIT, so the
 * production behaviour is verified in a fresh subprocess per scenario.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

function probe(env: Record<string, string | undefined>): string {
  const res = spawnSync('npx', ['tsx', 'tests/unit/probe-entry.ts'], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60_000,
    cwd: process.cwd(),
  })
  return (res.stdout ?? '').trim().split('\n').filter((l) => l.startsWith('GUARD')).join(' ')
}

test('production WITHOUT AUTH_SECRET: the guard refuses authentication (fail-closed)', () => {
  const out = probe({ NODE_ENV: 'production', AUTH_SECRET: '', NEXTAUTH_SECRET: '' })
  assert.match(out, /GUARD-THREW: AUTH_SECRET is required in production/, `got: ${out}`)
})

test('production WITH a configured secret: the guard passes', () => {
  const out = probe({ NODE_ENV: 'production', AUTH_SECRET: 'configured-secret-0123456789abcdef' })
  assert.match(out, /GUARD-PASSED/, `got: ${out}`)
})

test('dev without any secret: zero-config stays working', () => {
  const out = probe({ NODE_ENV: 'development', AUTH_SECRET: '', NEXTAUTH_SECRET: '' })
  assert.match(out, /GUARD-PASSED/, `got: ${out}`)
})
