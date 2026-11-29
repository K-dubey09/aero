/**
 * @module local-ai/runtime
 * The ONNX model runtime: lazy session loading (SLM + embedder, downloaded
 * from the HF CDN into MODEL_CACHE_DIR on first use, cached on globalThis),
 * background prewarm hooks, batched embedLocal, and generateLocal — one
 * serialized, wall-clock-deadlined generation with token streaming and a
 * bounded FIFO queue. Typed LocalAiWarmupError / LocalAiBusyError are the
 * caller's signal to fall back; this module never fakes success.
 */

import {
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
} from './config'

interface Transformers {
  pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<unknown>
  env: { allowLocalModels: boolean; allowRemoteModels: boolean; cacheDir: string; remoteHost: string }
  TextStreamer: new (tok: unknown, opts: Record<string, unknown>) => unknown
  InterruptableStoppingCriteria?: new () => { interrupt: () => void; reset: () => void }
}

type GenPipe = (messages: unknown, opts: Record<string, unknown>) => Promise<Array<{ generated_text: unknown }>>
type EmbedPipe = (texts: string | string[], opts: Record<string, unknown>) => Promise<{ tolist: () => Array<Array<number>> }>

const g = globalThis as unknown as {
  aeroSlm?: { pipe: GenPipe; stopping?: { interrupt: () => void; reset: () => void }; label: string }
  aeroEmbed?: EmbedPipe
  aeroSlmLoad?: Promise<{ pipe: GenPipe; stopping?: { interrupt: () => void; reset: () => void } }>
  aeroEmbedLoad?: Promise<EmbedPipe>
  aeroSlmChain?: Promise<void>
  aeroSlmQueue?: number
  aeroTf?: Transformers
}

async function transformers(): Promise<Transformers> {
  if (g.aeroTf) return g.aeroTf
  const tf = (await import('@huggingface/transformers')) as unknown as Transformers
  tf.env.allowLocalModels = false
  tf.env.cacheDir = MODEL_CACHE_DIR
  // container offline mode: weights are pre-fetched into MODEL_CACHE_DIR at
  // image build time (Dockerfile) — the runtime never opens the network
  tf.env.allowRemoteModels = !TRANSFORMERS_OFFLINE
  g.aeroTf = tf
  return tf
}

/** Loaded-model facts for /health-style introspection (no secrets, no paths). */
export function localAiStatus(): { slm: string; slmLoaded: boolean; embedder: string; embedderLoaded: boolean; queueMax: number; queued: number } {
  return {
    slm: SLM_MODEL_ID,
    slmLoaded: Boolean(g.aeroSlm),
    embedder: EMBED_MODEL_ID,
    embedderLoaded: Boolean(g.aeroEmbed),
    queueMax: SLM_QUEUE_MAX,
    queued: g.aeroSlmQueue ?? 0,
  }
}

/** Is the SLM session already loaded on THIS instance? (No downloads.) */
export function slmReady(): boolean {
  return Boolean(g.aeroSlm)
}

/** Warm the SLM in the background (fire-and-forget; errors land in the promise). */
export function prewarmSlm(): Promise<void> {
  return loadSlm().then(() => undefined)
}

/** Warm the embedder in the background (fire-and-forget; errors land in the promise). */
export function prewarmEmbedder(): Promise<void> {
  return loadEmbedder().then(() => undefined)
}

function loadSlm(): Promise<{ pipe: GenPipe; stopping?: { interrupt: () => void; reset: () => void } }> {
  if (g.aeroSlmLoad) return g.aeroSlmLoad
  g.aeroSlmLoad = (async () => {
    const t0 = Date.now()
    const tf = await transformers()
    const pipe = (await tf.pipeline('text-generation', SLM_MODEL_ID, { dtype: SLM_DTYPE, device: 'cpu' })) as GenPipe
    let stopping: { interrupt: () => void; reset: () => void } | undefined
    try {
      stopping = tf.InterruptableStoppingCriteria ? new tf.InterruptableStoppingCriteria() : undefined
    } catch {
      stopping = undefined
    }
    g.aeroSlm = { pipe, stopping, label: SLM_LABEL }
    console.log(`[local-ai] SLM ready in ${Date.now() - t0}ms — ${SLM_MODEL_ID} (${SLM_DTYPE}, cached in ${MODEL_CACHE_DIR})`)
    return { pipe, stopping }
  })()
  g.aeroSlmLoad.catch(() => {
    g.aeroSlmLoad = undefined // allow a retry on the next request
  })
  return g.aeroSlmLoad
}

function loadEmbedder(): Promise<EmbedPipe> {
  if (g.aeroEmbedLoad) return g.aeroEmbedLoad
  g.aeroEmbedLoad = (async () => {
    const t0 = Date.now()
    const tf = await transformers()
    const pipe = (await tf.pipeline('feature-extraction', EMBED_MODEL_ID, { dtype: 'q8', device: 'cpu' })) as EmbedPipe
    g.aeroEmbed = pipe
    console.log(`[local-ai] embedder ready in ${Date.now() - t0}ms — ${EMBED_MODEL_ID} (q8, 384-dim)`)
    return pipe
  })()
  g.aeroEmbedLoad.catch(() => {
    g.aeroEmbedLoad = undefined
  })
  return g.aeroEmbedLoad
}

/** Embed a batch of texts (384-dim, L2-normalised). Batched = parallel tokenisation. */
export async function embedLocal(texts: string[]): Promise<Float32Array[]> {
  if (!texts.length) return []
  const pipe = await loadEmbedder()
  const out = await pipe(texts.slice(0, 64), { pooling: 'mean', normalize: true })
  const rows = out.tolist()
  return rows.map((row) => new Float32Array(row))
}

export interface LocalGeneration {
  text: string
  tokens: number
  ttftMs: number
  genMs: number
  queuedMs: number
}

/**
 * One grounded SLM generation. Serialized through a mutex (CPU inference does
 * not parallelise); the queue is bounded so callers get an honest busy signal
 * instead of an unbounded wait. `deadlineMs` hard-stops generation via the
 * interrupt criteria; `onToken` streams deltas the moment they exist (TTFT).
 */
export async function generateLocal(
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  opts: {
    maxNewTokens?: number
    deadlineMs?: number
    onToken?: (token: string) => void
  } = {},
): Promise<LocalGeneration> {
  const queuedAt = Date.now()
  g.aeroSlmQueue = (g.aeroSlmQueue ?? 0) + 1
  if ((g.aeroSlmQueue ?? 0) > SLM_QUEUE_MAX) {
    g.aeroSlmQueue = (g.aeroSlmQueue ?? 1) - 1
    throw new LocalAiBusyError('SLM queue full')
  }
  let release!: () => void // lives at FUNCTION scope — finally must reach it
  try {
    // FIFO mutex: chain onto the previous turn via a released promise, so two
    // queued callers can NEVER overlap on the CPU inference session
    const prevTurn = g.aeroSlmChain ?? Promise.resolve()
    const myTurn = new Promise<void>((r) => {
      release = r
    })
    g.aeroSlmChain = myTurn
    await prevTurn
    const queuedMs = Date.now() - queuedAt
    // cold-start guard: race the model load against the guard budget. Losing
    // the race throws a typed warm-up error (caller falls back to the
    // deterministic answer) while loadSlm() keeps running in the background
    // — the NEXT request on this instance finds the session ready.
    let loaded: { pipe: GenPipe; stopping?: { interrupt: () => void; reset: () => void } }
    try {
      loaded = await Promise.race([
        loadSlm(),
        new Promise<never>((_, reject) => {
          const t = setTimeout(() => reject(new LocalAiWarmupError()), SLM_LOAD_GUARD_MS)
          if (typeof t === 'object' && t && typeof (t as { unref?: () => void }).unref === 'function') {
            ;(t as { unref: () => void }).unref() // a Node timer must never hold the process open
          }
        }),
      ])
    } catch (err) {
      if (err instanceof LocalAiWarmupError) throw err
      throw err // real load failure — caller's deterministic fallback
    }
    const { pipe, stopping } = loaded
    // The wall-clock budget covers GENERATION ONLY — a serverless cold start
    // may spend tens of seconds downloading the ONNX weights into /tmp, and
    // that must not eat the answer's budget (measured in production: the old
    // order interrupted every cold-start generation before its first token).
    const started = Date.now()
    const deadlineMs = opts.deadlineMs ?? SLM_BUDGET_MS
    const deadline = started + deadlineMs
    let tokens = 0
    let ttftMs = 0
    let text = ''
    let interrupted = false
    const tf = await transformers()
    const streamer = new tf.TextStreamer((pipe as unknown as { tokenizer: unknown }).tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: (token: string) => {
        if (!token) return
        tokens++
        if (ttftMs === 0) ttftMs = Date.now() - started
        text += token
        if (Date.now() > deadline && stopping && !interrupted) {
          interrupted = true
          stopping.interrupt()
        }
        try {
          opts.onToken?.(token)
        } catch {
          /* client stream closed mid-generation — keep collecting */
        }
      },
    })
    const genOpts: Record<string, unknown> = {
      max_new_tokens: Math.min(opts.maxNewTokens ?? SLM_MAX_NEW_TOKENS, SLM_MAX_NEW_TOKENS),
      do_sample: false,
      // NO repetition_penalty here: transformers.js applies it to PROMPT
      // tokens as well, which actively fights the few-shot pattern copying
      // the grounded rewrite depends on (measured: penalty 1.15 derails the
      // 135M model into hallucinated meta-text; plain greedy stays on-pattern).
      streamer,
    }
    if (stopping) {
      stopping.reset()
      genOpts.stopping_criteria = stopping
    }
    const out = (await pipe(messages, genOpts)) as Array<{ generated_text: unknown }>
    const last = out?.[out.length - 1]?.generated_text
    let finalText = text
    if (!finalText && last != null) {
      // non-streaming fallback: generated_text is the message list (last = assistant)
      finalText = Array.isArray(last)
        ? String((last[last.length - 1] as { content?: string })?.content ?? '')
        : String(last)
    }
    return { text: finalText, tokens, ttftMs, genMs: Date.now() - started, queuedMs }
  } finally {
    g.aeroSlmQueue = Math.max(0, (g.aeroSlmQueue ?? 1) - 1)
    // release the mutex slot even on error — the next queued turn proceeds
    if (typeof release === 'function') release()
  }
}

/** Typed warm-up signal: the SLM could not load inside the cold-start guard —
 *  the caller serves the deterministic path NOW while the load continues. */
export class LocalAiWarmupError extends Error {
  constructor(message = 'SLM still warming up (model download/init exceeds the load guard)') {
    super(message)
    this.name = 'LocalAiWarmupError'
  }
}

/** Typed busy signal so callers can answer honestly instead of hanging. */
export class LocalAiBusyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalAiBusyError'
  }
}
