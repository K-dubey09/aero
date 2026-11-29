/**
 * AERO Local — a runtime-downloaded ONNX SLM (≤150 MB) + embedder that give
 * the assistant an offline, zero-quota generative tier. Public facade.
 *
 * Design constraints (all deliberate):
 *  - NOTHING is committed to the repo: both models are fetched from the HF
 *    CDN on first use and cached in /tmp (writable on Vercel). A cold instance
 *    pays one download; warm instances keep the session alive in memory.
 *  - The models load LAZILY; one generation at a time per instance (bounded
 *    FIFO queue) with honest typed busy/warm-up errors instead of hangs.
 *  - Low TTFT: int8 (q8) weights, smallest grounding prompt, hard token cap
 *    and a wall-clock deadline enforced through InterruptableStoppingCriteria.
 *  - EVERY failure is the caller's signal to fall back — typed errors only,
 *    never fake success.
 *
 * This file is the PUBLIC FACADE: implementation lives in src/lib/local-ai/*
 * (config, prompt, verify, runtime). Re-exports only, so every existing
 * import — app code, tests and the smoke script — keeps working unchanged.
 * Key inputs: env config, chat context, grounding facts. Key outputs: chat
 * messages, verified generation text, 384-dim embeddings, /health status.
 */

export {
  SLM_MODEL_ID,
  SLM_DTYPE,
  EMBED_MODEL_ID,
  SLM_MAX_NEW_TOKENS,
  SLM_BUDGET_MS,
  SLM_QUEUE_MAX,
  MODEL_CACHE_DIR,
  SLM_LOAD_GUARD_MS,
  TRANSFORMERS_OFFLINE,
  SLM_LABEL,
  localSlmAllowed,
  localSlmEnabled,
} from './local-ai/config'

export { adviceConsistent, requiredHints, buildGroundedMessages } from './local-ai/prompt'
export type { GroundedPromptInput } from './local-ai/prompt'

export { validateLocalAnswer, noInventedNumbers, groundedEnough } from './local-ai/verify'

export { localAiStatus, slmReady, prewarmSlm, prewarmEmbedder, embedLocal, generateLocal } from './local-ai/runtime'
export type { LocalGeneration } from './local-ai/runtime'
export { LocalAiWarmupError, LocalAiBusyError } from './local-ai/runtime'
