#!/usr/bin/env node
/**
 * Environment-variable parity gate (v4.9 CI hardening).
 *
 * Every `process.env.X` referenced by the runtime MUST be documented in
 * .env.example (or appear on the explicit allowlist below for
 * platform-injected variables). Undocumented variables are exactly how
 * "works on my machine" deployments lose a database or a cache tier in
 * production — this gate makes that drift impossible to merge.
 *
 * Exits 1 listing every missing variable. Zero dependencies.
 */

import fs from 'fs'
import path from 'path'

const ROOT = process.cwd()

/** Platform/runtime-injected or tool-only variables that never need docs. */
const ALLOWED = new Set([
  // Node/runtime + frameworks
  'NODE_ENV', 'PORT', 'HOSTNAME', 'NEXT_RUNTIME', 'NEXT_TELEMETRY_DISABLED',
  'CI', 'TZ', 'NODE_OPTIONS', 'npm_',
  // Hosting platform injections
  'VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'NETLIFY', 'CF_PAGES',
  'DYNO', 'RENDER', 'WEBSITE_',
  // Build tooling (onnxruntime installer switch)
  'ONNXRUNTIME_NODE_INSTALL_CUDA',
  // Canonical database credentials (referenced by db/resolve + harnesses)
  'TURSO_DATABASE_URL',
  'TURSO_AUTH_TOKEN',
  // Dev/test harness toggles — scripts/*.mjs only, never deployment config
  'MOCK_PORT', 'MOCK_UPSTASH_PORT', 'BASE_URL', 'BENCH_STATE', 'E2E_DEBUG',
  'AERO_MIG_ALLOW_DEV_SECRET',
])

function listSourceFiles(dir, out = []) {
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, name.name)
    if (name.isDirectory()) listSourceFiles(p, out)
    else if (/\.(ts|tsx|mjs|js)$/.test(name.name)) out.push(p)
  }
  return out
}

function collectEnvRefs() {
  const refs = new Map() // var -> [file:line]
  for (const base of ['src', 'scripts']) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const file of listSourceFiles(dir)) {
      if (file.endsWith('scripts/verify-env.mjs')) continue // never scan this gate itself
      const text = fs.readFileSync(file, 'utf8')
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        // process.env.FOO  and  process.env['FOO'] — but not process.env.something-dynamic
        const matches = [...lines[i].matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)]
        for (const m of matches) {
          const name = m[1] ?? m[2]
          if (!refs.has(name)) refs.set(name, [])
          refs.get(name).push(`${path.relative(ROOT, file)}:${i + 1}`)
        }
      }
    }
  }
  return refs
}

function collectDocumented() {
  const file = path.join(ROOT, '.env.example')
  if (!fs.existsSync(file)) return new Set()
  const documented = new Set()
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    // documented = the var appears anywhere in the file (commented examples count —
    // an optional var is documented by its own comment block)
    for (const m of line.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) documented.add(m[1])
  }
  return documented
}

const refs = collectEnvRefs()
const documented = collectDocumented()
const missing = []
for (const [name, sites] of [...refs.entries()].sort()) {
  if (ALLOWED.has(name) || documented.has(name)) continue
  if ([...ALLOWED].some((a) => name.startsWith(a))) continue
  missing.push(`${name}  (used at ${sites.slice(0, 3).join(', ')})`)
}

if (missing.length) {
  console.error('[verify-env] UNDOCUMENTED environment variables:\n')
  for (const m of missing) console.error(`  ✖ ${m}`)
  console.error(`\nAdd each variable to .env.example (with setup instructions) or the allowlist in scripts/verify-env.mjs.`)
  process.exit(1)
}

console.log(`[verify-env] OK — ${refs.size} runtime env variables, all documented or platform-injected`)
