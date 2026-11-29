#!/usr/bin/env node
/**
 * Model pre-fetch — downloads the on-device SLM + embedder into a target
 * directory so containers boot FULLY OFFLINE (zero cold-start network).
 *
 * Used by the Dockerfile builder stage (weights baked into the image at
 * /app/.cache/aero-models with HF_HOME) and by operators who want a warm
 * cache on a persistent host:
 *
 *   node scripts/prefetch-models.mjs [--dir /app/.cache/aero-models]
 *
 * The download reuses the EXACT model ids + dtypes the runtime uses
 * (src/lib/local-ai.ts), so a pre-fetched cache can never drift from what
 * the server loads. Verifies non-empty ONNX weight files before declaring
 * success; exits non-zero on any failure so image builds fail loudly.
 */
const args = process.argv.slice(2)
const dirFlag = args.indexOf('--dir')
const targetDir = dirFlag >= 0 ? args[dirFlag + 1] : process.env.AERO_MODEL_CACHE?.trim() || '/tmp/aero-models'

// keep ids/dtypes in lock-step with src/lib/local-ai.ts
const SLM_MODEL_ID = process.env.AERO_SLM_MODEL?.trim() || 'onnx-community/SmolLM2-135M-Instruct-ONNX-MHA'
const SLM_DTYPE = process.env.AERO_SLM_DTYPE?.trim() || 'q8'
const EMBED_MODEL_ID = process.env.AERO_EMBED_MODEL?.trim() || 'Xenova/bge-small-en-v1.5'

console.log(`[prefetch] target dir: ${targetDir}`)
console.log(`[prefetch] SLM: ${SLM_MODEL_ID} (${SLM_DTYPE}) · embedder: ${EMBED_MODEL_ID}`)

const { pipeline, env } = await import('@huggingface/transformers')
env.cacheDir = targetDir
env.allowLocalModels = false // fetch from the CDN (or reuse an existing cache)
env.allowRemoteModels = true

const t0 = Date.now()
await pipeline('text-generation', SLM_MODEL_ID, { dtype: SLM_DTYPE, device: 'cpu' })
console.log(`[prefetch] SLM loaded in ${Date.now() - t0}ms`)

const t1 = Date.now()
await pipeline('feature-extraction', EMBED_MODEL_ID, { dtype: 'q8', device: 'cpu' })
console.log(`[prefetch] embedder loaded in ${Date.now() - t1}ms`)

// verify the cache actually landed on disk (files exist and are non-empty)
const { readdirSync, statSync } = await import('node:fs')
const walk = (dir) => {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = `${dir}/${entry.name}`
    if (entry.isDirectory()) out.push(...walk(p))
    else out.push({ path: p, size: statSync(p).size })
  }
  return out
}
let files
try {
  files = walk(targetDir)
} catch (e) {
  console.error(`[prefetch] FAILED: cache directory missing after download: ${e.message}`)
  process.exit(1)
}
const bytes = files.reduce((s, f) => s + f.size, 0)
const onnx = files.filter((f) => f.path.endsWith('.onnx') && f.size > 1_000_000)
console.log(`[prefetch] cache: ${files.length} files, ${(bytes / 1e6).toFixed(1)} MB total, ${onnx.length} ONNX weight file(s)`)
if (!onnx.length) {
  console.error('[prefetch] FAILED: no ONNX weight files found in the cache — refusing to declare success')
  process.exit(1)
}
console.log('[prefetch] SUCCESS — set TRANSFORMERS_OFFLINE=1 and AERO_MODEL_CACHE to this dir at runtime')
