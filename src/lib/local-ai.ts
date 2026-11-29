/**
 * AERO Local — a runtime-downloaded ONNX SLM (≤150 MB) + embedder that give
 * the assistant an offline, zero-quota generative tier.
 *
 * Design constraints (all deliberate):
 *  - NOTHING is committed to the repo: both models are fetched from the HF
 *    CDN on first use and cached in /tmp (writable on Vercel). A cold instance
 *    pays one download; warm instances keep the session alive in memory.
 *  - The models load LAZILY — the first request that actually needs them pays
 *    the cost; request paths that never miss the NLP engine never load them.
 *  - One generation at a time per instance (a promise-chain mutex with a
 *    bounded queue): ONNX CPU inference does not benefit from concurrent
 *    sessions, so callers queue and get honest "busy" errors instead of
 *    memory blowups. Embeddings ARE batched (true parallel tokenisation).
 *  - Low TTFT: int8 (q8) weights — the fastest CPU dtype for ORT, the smallest
 *    prompt that grounds the answer, a hard max_new_tokens cap and a
 *    wall-clock deadline enforced through InterruptableStoppingCriteria.
 *  - EVERY failure is the caller's signal to fall back — this module throws
 *    typed errors and never logs fake success.
 */
import type { NlpLang } from './nlp-chat'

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

/* ------------------------------------------------------------ pure helpers */

export interface GroundedPromptInput {
  question: string
  facts: string[]
  knowledge: Array<{ title: string; body: string; kind: string }>
  history: Array<{ role: string; content: string }>
  lang: NlpLang
  surface: 'web' | 'telegram'
  familyNote?: string
  /** the verified skeleton — when present the model's job is a natural
   *  REWRITE of this exact draft (numbers must survive unchanged) */
  templateAnswer?: string
}

const SYSTEM_RULES = [
  'You are AERO, an air-quality copilot for India (CPCB National AQI, 0-500).',
  'Copy every number EXACTLY from the FACTS. Never invent numbers, places or medical claims.',
  'Write 2-3 short plain-text sentences (no markdown, no lists, no emojis), mirroring the example pattern.',
].join(' ')

/** Short, focused system line for the skeleton-rewrite path — measured to be
 *  the only configuration a 135M model keeps on-pattern (a long persona
 *  prompt derails it into meta-text about "rewriting"). */
const REWRITE_RULES = 'You rewrite air-quality drafts in a friendly tone, keeping every number exactly.'

const EXAMPLE_FACTS = ['Current AQI (CPCB): 92', 'category "Satisfactory"', 'Dominant pollutant: PM10']
const EXAMPLE_ANSWER = 'AQI is 92 (Satisfactory) right now. Air is comfortable for most people; sensitive groups can go outdoors normally. Cleanest window: see the dashboard.'
/** Worked draft→rewrite pair: teaches the 135M model the STYLE transformation
 *  (numbers survive, tone changes, nothing new is invented) instead of
 *  describing it — small models copy patterns, they do not follow rules.
 *  CRITICAL: the example rewrite PRESERVES the draft's advice semantics — a
 *  pattern-copied tail must never flip "safe" into "unsafe" for poor air. */
const EXAMPLE_DRAFT = 'AQI is 92 (Satisfactory) right now in Pune. Air is comfortable for most people; sensitive groups can go outdoors normally. Cleanest window: 09:00-12:00.'
const EXAMPLE_REWRITE = 'Pune sits at AQI 92 (Satisfactory) right now — comfortable air for most people, and sensitive groups can head outdoors as usual. Best window: 09:00-12:00.'

/**
 * Pure + tested: the SAFETY guard for the rewrite path. The gate already
 * forces numbers + category into the answer; this clause forces the ADVICE
 * direction to survive the rewrite: when the skeleton is advisory-negative
 * (avoid/indoors/masks...), the answer must carry at least one of those
 * keywords, and vice versa. Blocks "AQI 338 — outdoor plans look fine!".
 */
export function adviceConsistent(answer: string, skeleton: string): boolean {
  const a = (answer ?? '').toLowerCase()
  const s = (skeleton ?? '').toLowerCase()
  const NEG = ['avoid', 'indoors', 'indoor', 'n95', 'mask', 'exertion', 'limit', 'shorten', 'reduce', 'stay inside', 'keep', 'purifier', 'minimise', 'minimize', 'skip', 'cancel', 'stop', 'hold', 'postpone', 'worse', 'unhealthy', 'hazardous', 'risky']
  const POS = ['comfortable', 'enjoy', 'fine', 'clean', 'normal', 'outdoor', 'good', 'moderate', 'acceptable', 'improve', 'improving']
  const negSkeleton = NEG.some((k) => s.includes(k))
  const posSkeleton = POS.some((k) => s.includes(k))
  if (negSkeleton && !NEG.some((k) => a.includes(k))) return false
  if (posSkeleton && !POS.some((k) => a.includes(k))) return false
  return true
}

/**
 * Pure + tested: the copy-slots a 135M model must carry into its rewrite.
 * Presented to the model as an explicit "MUST INCLUDE" line — slot-filling is
 * the one task tiny models do reliably, free paraphrase is not.
 */
export function requiredHints(facts: string[]): string {
  const hints: string[] = []
  for (const raw of facts) {
    const line = raw.trim()
    let m = line.match(/AQI[^0-9]{0,20}(\d{1,3})/i)
    if (m) hints.push(`AQI ${Math.round(Number(m[1]))}`)
    m = line.match(/category\s+"?([A-Za-z ][A-Za-z ]{2,24})"?/i)
    if (m) hints.push(m[1].trim())
    m = line.match(/(?:cleanest[^:]*window[^:]*|window[^:]*):\s*([0-9]{1,2}[:.][0-9]{2}\s*-\s*[0-9]{1,2}[:.][0-9]{2})/i)
    if (m) hints.push(`window ${m[1].replace(/\s+/g, '')}`)
  }
  return [...new Set(hints)].slice(0, 4).join(' · ')
}

/**
 * Pure + tested: builds the chat messages for the grounded SLM turn.
 *
 * A 135M model cannot follow instructions — it continues PATTERNS. So the
 * prompt is true few-shot through chat turns: one demonstrated DRAFT→REWRITE
 * (or FACTS→ANSWER) pair, then the real input as the next user turn for the
 * model to complete. The verified skeleton carries all numbers; the model
 * only changes the wording.
 */
export function buildGroundedMessages(input: GroundedPromptInput): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  type Msg = { role: 'system' | 'user' | 'assistant'; content: string }
  const msgs: Msg[] = [{ role: 'system', content: SYSTEM_RULES }]

  if (input.templateAnswer) {
    // ---- skeleton-rewrite path: pure DRAFT→REWRITE pattern completion.
    // Dialogue history is deliberately dropped here — the pattern and the
    // numbers ARE the context; extra turns only pull the model off-pattern.
    // (Config F measured best: short system line + one demonstrated pair,
    // plus a MUST INCLUDE slot list — free paraphrase fails, slot-fill works.)
    const tail = input.lang === 'hinglish' ? ' (reply in Hinglish, Latin script)' : ''
    msgs[0] = { role: 'system', content: REWRITE_RULES }
    // TWO demonstrated pairs — the NLP templates come in two shapes (data-rich
    // and advice-only); each example rewrite derives EVERY clause from its own
    // draft, so the model learns the mapping instead of echoing one tail
    const demoHints = 'AQI 92 · Satisfactory · window 09:00-12:00'
    msgs.push({ role: 'user', content: `DRAFT: "${EXAMPLE_DRAFT}"\nMUST INCLUDE: ${demoHints}\nREWRITE:` })
    msgs.push({ role: 'assistant', content: EXAMPLE_REWRITE })
    const shortDraft = 'Cancel outdoor workouts today. Cleanest window: 09:00-12:00.'
    const shortRewrite = 'Outdoor workouts are cancelled today — move them indoors; the cleanest window is 09:00-12:00.'
    msgs.push({ role: 'user', content: `DRAFT: "${shortDraft}"\nMUST INCLUDE: window 09:00-12:00\nREWRITE:` })
    msgs.push({ role: 'assistant', content: shortRewrite })
    const realHints = requiredHints(input.facts)
    msgs.push({
      role: 'user',
      content: `DRAFT: "${input.templateAnswer}"${realHints ? `\nMUST INCLUDE: ${realHints}` : ''}\nREWRITE:${tail}`,
    })
    return msgs
  }

  // ---- knowledge/FACTS path: demonstrated FACTS→QUESTION→ANSWER turn
  const demoFacts = EXAMPLE_FACTS.map((f) => `- ${f}`).join('\n')
  msgs.push({ role: 'user', content: `FACTS:\n${demoFacts}\nQUESTION: Can we plan a picnic this weekend?\nANSWER:` })
  msgs.push({ role: 'assistant', content: EXAMPLE_ANSWER })
  const parts: string[] = []
  const factLines = input.facts.filter((f) => f && f.trim()).map((f) => `- ${f.trim()}`)
  if (factLines.length) parts.push(`FACTS:\n${factLines.join('\n')}`)
  if (input.familyNote?.trim()) parts.push(`USER CONTEXT: ${input.familyNote.trim()}`)
  const kn = input.knowledge.slice(0, input.facts.length ? 2 : 4)
  if (kn.length) {
    parts.push(
      'KNOWLEDGE (from our own database, may be slightly stale):\n' +
        kn.map((k) => `- (${k.kind}) ${k.title ? `${k.title}: ` : ''}${k.body}`).join('\n'),
    )
  }
  let real = parts.join('\n\n')
  if (real) real += '\n\n'
  real += `QUESTION: ${input.question}\nANSWER:`
  if (input.lang === 'hinglish') real += ' (reply in Hinglish, Latin script)'
  // last 2 turns of real history keep follow-ups coherent without bloating TTFT
  for (const m of input.history.slice(-2)) {
    if (m?.content?.trim()) msgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content.slice(0, 400) })
  }
  msgs.push({ role: 'user', content: real })
  return msgs
}

/**
 * Pure + tested: accept only answers a 135M model can honestly give —
 * plain text, bounded length, no markdown debris, no refusal loops,
 * no chatty lead-ins.
 */
export function validateLocalAnswer(raw: string, minChars = 28, maxChars = 700): string | null {
  const text = (raw ?? '')
    .replace(/<\|[a-z]+\|>/g, '') // stray special tokens
    // the model may echo the prompt's slot list ("MUST INCLUDE … REWRITE:") —
    // echoing it would satisfy the numeric gate WITHOUT containing the real
    // answer, so it is stripped before anything else
    .replace(/\bmust include\b[\s\S]*$/i, '')
    .replace(/\bdraft\s*:[\s\S]*$/i, '') // the model may start echoing the prompt's next turn — cut it
    .replace(/\brewrite\s*:\s*$/i, '')
    .replace(/\*\*|__|#{1,6}\s*|`{1,3}/g, '') // markdown debris
    .replace(/^\s*(the correct response would be:|answer:|here('s| is) the answer:?|sure!?|certainly!?)\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length < minChars) return null
  const lower = text.toLowerCase()
  if (/^(i(')?m sorry|i can('?t|not)|as an ai)/.test(lower)) return null
  if (text.length <= maxChars) return text
  const cut = text.slice(0, maxChars)
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  return (stop > maxChars * 0.5 ? cut.slice(0, stop + 1) : cut + '…').trim()
}

/**
 * Pure + tested: a 135M model hallucinates numbers — so a generated answer is
 * only accepted when EVERY 3+ digit number it mentions already exists in the
 * grounding text (facts + knowledge). "AQI 338" is fine when the facts say
 * 338; an invented "AQI 250" is rejected and the caller falls back to the
 * deterministic skeleton.
 */
export function noInventedNumbers(answer: string, grounding: string): boolean {
  const mentioned = answer.match(/\d{3,}/g) ?? []
  if (!mentioned.length) return true
  return mentioned.every((n) => grounding.includes(n))
}

/**
 * Pure + tested: the FULL verification gate for a generated answer.
 *  1. no invented 3+ digit numbers
 *  2. ≥ 30% of the answer's 4+ letter words come from the grounding text —
 *     blocks fluent but unrelated hallucination ("inspection", "cleanup")
 *  3. when live facts carry an AQI + category, the answer MUST repeat both —
 *     a data question answered without the data is wrong however fluent
 */
export function groundedEnough(
  answer: string,
  grounding: string,
  requireAll?: { aqi?: number; category?: string },
): boolean {
  if (!answer?.trim()) return false
  if (!noInventedNumbers(answer, grounding)) return false
  const words = answer.toLowerCase().match(/[a-z]{4,}/g) ?? []
  if (words.length) {
    const hay = new Set((grounding.toLowerCase().match(/[a-z]{4,}/g) ?? []))
    const known = words.filter((w) => hay.has(w)).length
    if (known / words.length < 0.3) return false
  }
  if (requireAll?.aqi != null && !answer.includes(String(requireAll.aqi))) return false
  if (requireAll?.category && !answer.toLowerCase().includes(requireAll.category.toLowerCase())) return false
  return true
}

/* ------------------------------------------------------------ model runtime */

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
