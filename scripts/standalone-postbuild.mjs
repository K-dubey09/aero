#!/usr/bin/env node
/**
 * Post-build step for `output: "standalone"`.
 * Copies runtime assets next to .next/standalone/server.js:
 *   - .next/static  (client chunks)
 *   - public        (icons, manifest, robots)
 *   - db            (SQLite file for the family-health feature)
 * Cross-platform (Node fs), replaces the previous `cp -r` chain.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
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
 * means a crash on first inference. Copy the CURRENT platform's native dir
 * next to the traced binding so standalone deployments (Docker, Render,
 * Vercel via its Node runtime) work out of the box. Models themselves are
 * runtime-downloaded — no weights ship in the repo or the bundle.
 * The NAPI directory name varies by onnxruntime-node version (napi-v3 …
 * napi-v6), so it is discovered instead of hardcoded.
 */
try {
  const ortBin = path.join(root, 'node_modules', 'onnxruntime-node', 'bin')
  const napiDir = existsSync(ortBin)
    ? (readdirSync(ortBin).find((d) => /^napi-v\d+$/.test(d)) ?? null)
    : null
  if (napiDir) {
    const ortSrc = path.join(ortBin, napiDir, process.platform, process.arch)
    const ortDest = path.join(dest, 'node_modules', 'onnxruntime-node', 'bin', napiDir, process.platform, process.arch)
    // copy ONLY what CPU inference dlopens — the dir also holds a 272 MB CUDA
    // provider and a TensorRT provider that a serverless CPU never loads
    const ORT_NATIVE_FILES = [
      'libonnxruntime.so.1',
      'onnxruntime_binding.node',
      'libonnxruntime_providers_shared.so',
    ]
    if (existsSync(ortSrc)) {
      mkdirSync(ortDest, { recursive: true })
      let copied = 0
      for (const f of ORT_NATIVE_FILES) {
        const src = path.join(ortSrc, f)
        if (existsSync(src)) {
          cpSync(src, path.join(ortDest, f))
          copied++
        }
      }
      console.log(`[postbuild] copied onnxruntime-node native libs (${napiDir}, ${process.platform}/${process.arch}, ${copied}/${ORT_NATIVE_FILES.length} files — CPU-only, no CUDA)`)
    } else {
      console.warn(`[postbuild] onnxruntime-node ${napiDir} has no ${process.platform}/${process.arch} build — AERO Local stays disabled`)
    }
  } else {
    console.warn('[postbuild] onnxruntime-node native libs not present — AERO Local will download nothing and stay disabled')
  }
} catch (err) {
  console.warn('[postbuild] onnxruntime copy failed (non-fatal):', err instanceof Error ? err.message : err)
}

/* --- Turbopack-patched external packages (@huggingface/transformers-<hash>) ---
 * Turbopack (Next 16) stages a patched copy of certain server-external
 * packages as `node_modules/<pkg>-<hash>`, records that path in the build's
 * nft.json traces, then deletes the staging copy — so the standalone bundle
 * references a module that no longer exists on disk ("Failed to load external
 * module … transformers-<hash>" on first inference). Materialise it: for every
 * hashed reference in the traces whose BASE package exists in node_modules,
 * copy the real package into standalone/node_modules/<pkg>-<hash>.
 */
try {
  const HASH_RE = /node_modules\/(@?[\w.@/-]+?)-([0-9a-f]{16})(?=["'\s/\\])/g
  const serverDir = path.join(dest, '.next', 'server')
  const staged = new Set()
  const walkNft = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walkNft(p)
      else if (e.name.endsWith('.nft.json')) {
        for (const m of readFileSync(p, 'utf8').matchAll(HASH_RE)) staged.add(`${m[1]}-${m[2]}`)
      }
    }
  }
  walkNft(serverDir)
  let materialised = 0
  for (const name of staged) {
    const base = name.replace(/-([0-9a-f]{16})$/, '')
    const srcPkg = path.join(root, 'node_modules', base)
    if (!existsSync(srcPkg)) continue
    // 1) standalone tree (local `next start` / Docker / Render resolve here)
    const destPkg = path.join(dest, 'node_modules', name)
    if (!existsSync(destPkg)) {
      mkdirSync(path.dirname(destPkg), { recursive: true })
      cpSync(srcPkg, destPkg, { recursive: true })
      materialised++
    }
    // 2) ROOT node_modules under its hashed name — Vercel does NOT use
    //    .next/standalone; it packages the nft.json traces relative to the
    //    repo root into the lambda (/var/task/node_modules/<pkg>-<hash>).
    //    The staged copy must exist in the project tree when that packaging
    //    happens (postbuild runs inside the build command, so it does).
    const rootStaged = path.join(root, 'node_modules', name)
    if (!existsSync(rootStaged)) {
      cpSync(srcPkg, rootStaged, { recursive: true })
      materialised++
    }
    console.log(`[postbuild] materialised Turbopack-staged external: ${name}`)
  }
  if (!materialised) console.log('[postbuild] no staged externals to materialise')
} catch (err) {
  console.warn('[postbuild] staged-external copy failed (non-fatal):', err instanceof Error ? err.message : err)
}

/* --- AERO Local runtime dependencies (full copies) ------------------------
 * Next's output tracing captures only the files it BELIEVES are reachable,
 * and it misses CJS/ESM halves of packages loaded dynamically by
 * @huggingface/transformers (onnxruntime-common ships both dist/cjs and
 * dist/esm; tracing kept only one — the SLM tier then crashes on first
 * inference). Copy the AI runtime's whole dependency set verbatim: small
 * packages, and correctness beats a few hundred KB of bundle.
 */
try {
  const AI_RUNTIME_PKGS = [
    'onnxruntime-common',
    '@huggingface/jinja',
    '@huggingface/tokenizers',
    'sharp',
  ]
  for (const pkg of AI_RUNTIME_PKGS) {
    const from = path.join(root, 'node_modules', pkg)
    const to = path.join(dest, 'node_modules', pkg)
    if (!existsSync(from)) {
      console.warn(`[postbuild] AI dep missing from node_modules (not installed?): ${pkg}`)
      continue
    }
    mkdirSync(path.dirname(to), { recursive: true })
    cpSync(from, to, { recursive: true })
    console.log(`[postbuild] copied ${pkg} (full package, all dist formats)`)
  }
} catch (err) {
  console.warn('[postbuild] AI-dep copy failed (non-fatal):', err instanceof Error ? err.message : err)
}

console.log('[postbuild] done')
