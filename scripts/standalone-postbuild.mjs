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

/* --- onnxruntime native libraries (the AERO Local SLM tier) ---------------
 * Next's output file tracing includes the NAPI binding but NOT the shared
 * library it dlopens at runtime (libonnxruntime.so.1) — on serverless that
 * means a crash on first inference. Copy the CURRENT platform's napi-v3
 * native dir next to the traced binding so standalone deployments (Docker,
 * Render, Vercel via its Node runtime) work out of the box. Models themselves
 * are runtime-downloaded — no weights ship in the repo or the bundle.
 */
try {
  const ortSrc = path.join(root, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v3', process.platform, process.arch)
  const ortDest = path.join(dest, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v3', process.platform, process.arch)
  if (existsSync(ortSrc)) {
    mkdirSync(ortDest, { recursive: true })
    cpSync(ortSrc, ortDest, { recursive: true })
    console.log(`[postbuild] copied onnxruntime-node native libs (${process.platform}/${process.arch})`)
  } else {
    console.warn('[postbuild] onnxruntime-node native libs not present — AERO Local will download nothing and stay disabled')
  }
} catch (err) {
  console.warn('[postbuild] onnxruntime copy failed (non-fatal):', err instanceof Error ? err.message : err)
}

console.log('[postbuild] done')
