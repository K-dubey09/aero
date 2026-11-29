/**
 * @module local-ai/config
 * Configuration for the on-device SLM tier: model ids (SmolLM2 ONNX,
 * BGE-small embedder), dtype, token/latency budgets, queue bound, cache dir
 * and the cold-serverless load guard — every knob env-overridable and
 * clamped. Also the AERO_LOCAL_SLM feature flag (off/auto/on). Constants only,
 * evaluated once at module load.
 */

/* ------------------------------------------------------------ configuration */

export const SLM_MODEL_ID = process.env.AERO_SLM_MODEL?.trim() || 'onnx-community/SmolLM2-135M-Instruct-ONNX-MHA'
export const SLM_DTYPE = (process.env.AERO_SLM_DTYPE?.trim() || 'q8') as 'q8' | 'q4f16' | 'fp16' | 'fp32'
/** BGE-small-en-v1.5 — retrieval-TUNED (question → passage), 384-dim, q8 ≈ 33 MB.
 *  (History: MiniLM scored AQI briefs BELOW irrelevant sentences on our
 *  probes — BGE exists precisely for this query/passage asymmetry.) Queries must carry the
 *  BGE s2p prefix (see RAG_QUERY_PREFIX in rag-core). */
export const EMBED_MODEL_ID = process.env.AERO_EMBED_MODEL?.trim() || 'Xenova/bge-small-en-v1.5'
export const SLM_MAX_NEW_TOKENS = clampInt(process.env.AERO_SLM_MAX_TOKENS, 24, 320, 140)
export const SLM_BUDGET_MS = clampInt(process.env.AERO_SLM_BUDGET_MS, 3_000, 55_000, 22_000)
export const SLM_QUEUE_MAX = clampInt(process.env.AERO_SLM_QUEUE_MAX, 1, 32, 6)
export const MODEL_CACHE_DIR = process.env.AERO_MODEL_CACHE?.trim() || '/tmp/aero-models'
/**
 * Cold-serverless guard: if the SLM session (download + ONNX init) cannot
 * load within this budget, the caller gets a typed warm-up signal and serves
 * the deterministic rule-grounded path IMMEDIATELY while the load continues
 * in the background for subsequent requests — every user response completes
 * well inside the function timeout even on a frozen instance.
 */
export const SLM_LOAD_GUARD_MS = clampInt(process.env.AERO_SLM_LOAD_GUARD_MS, 1_000, 30_000, 4_500)
/** '1' = never touch the HF CDN (containers with pre-fetched weights boot fully offline). */
export const TRANSFORMERS_OFFLINE = process.env.TRANSFORMERS_OFFLINE === '1'

export const SLM_LABEL = `AERO Local (SmolLM2-135M · ${SLM_DTYPE})`

function clampInt(raw: string | undefined, min: number, max: number, dflt: number): number {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt
}

/**
 * Pure + tested: is the local SLM tier allowed to run at all?
 *   off  → never (e2e runs, or an operator who does not want /tmp downloads)
 *   on   → always allowed (the caller still decides WHEN)
 *   auto → allowed (the tier only fires when remote brains are unavailable)
 */
export function localSlmAllowed(flag: string | undefined): boolean {
  const f = (flag ?? 'auto').trim().toLowerCase()
  return f !== 'off'
}

export function localSlmEnabled(): boolean {
  return localSlmAllowed(process.env.AERO_LOCAL_SLM)
}
