#!/usr/bin/env node
/**
 * Post-build step for `output: "standalone"`.
 * Copies runtime assets next to .next/standalone/server.js:
 *   - .next/static  (client chunks)
 *   - public        (icons, manifest, robots)
 *   - db            (SQLite file for the family-health feature)
 * Cross-platform (Node fs), replaces the previous `cp -r` chain.
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const dest = path.join(root, '.next', 'standalone')

if (!existsSync(dest)) {
  console.error('[postbuild] .next/standalone not found — was `next build` run with output:"standalone"?')
  process.exit(0)
}

const copies = [
  ['.next/static', '.next/static'],
  ['public', 'public'],
  ['db', 'db'],
]

for (const [src, rel] of copies) {
  const from = path.join(root, src)
  const to = path.join(dest, rel)
  if (!existsSync(from)) {
    console.warn(`[postbuild] skipping ${src} (not present)`)
    continue
  }
  mkdirSync(path.dirname(to), { recursive: true })
  cpSync(from, to, { recursive: true })
  console.log(`[postbuild] copied ${src} -> .next/standalone/${rel}`)
}

console.log('[postbuild] done')
