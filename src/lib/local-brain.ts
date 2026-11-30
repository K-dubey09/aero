/**
 * AERO Local brain — the offline generative tier that sits UNDER the NLP
 * engine and serves BOTH the web chat and the Telegram bot.
 *
 * Decision flow (shared with the two callers):
 *   NLP intent match  → deterministic answer (unchanged, 0 ms)
 *   no intent match   → THIS module:
 *        1. harness tool assist — deterministic tool planning still runs, so a
 *           question naming another place pulls that place's live snapshot
 *           through the SAME get_air_snapshot executor the Gemini agent uses
 *        2. RAG retrieval — top-k chunks from OUR database (past AI answers,
 *           fresh AQI summaries, static CPCB/WHO knowledge)
 *        3. SLM composition — the ≤150 MB on-device SmolLM2 writes the reply
 *           from those facts alone, streamed token-by-token; the output is
 *           VERIFIED (no invented numbers) before it reaches the user
 *   4. skeleton floor — when the SLM is busy/unavailable/fails verification,
 *      a deterministic composer builds the answer from the SAME facts, so the
 *      tier NEVER hallucinates and NEVER answers worse than the NLP engine
 *
 * Every step degrades independently. This module NEVER throws.
 */
import { executeToolCall, placeMentionCount, type AgentSubject } from './agent'
import { detectLanguage, type NlpLang } from './nlp-chat'
import {
  generateLocal,
  localSlmEnabled,
  buildGroundedMessages,
  validateLocalAnswer,
  groundedEnough,
  adviceConsistent,
  prewarmSlm,
  prewarmEmbedder,
} from './local-ai'
import { adviceForCategory } from './rag-core'
import { ragRetrieve, type RagHit } from './rag'
import { sanitizeContextText, privateScopeFor } from './guardrails'

export interface LocalBrainTurn {
  subject?: AgentSubject
  question: string
  history: Array<{ role: string; content: string }>
  /** grounded fact lines for the CURRENT place (dashboard ctx / bot live block) */
  facts: string[]
  /** user context note (family summary line from the live request, never stored) */
  familyNote?: string
  toolsEnabled?: boolean
  surface: 'web' | 'telegram'
  budgetMs?: number
  /** a verified deterministic answer to REWRITE (v4.4: the NLP engine's data
   *  intent reply) — used as the template AND the floor; without it the
   *  skeleton is composed from the facts here */
  preferredTemplate?: string
  /** authenticated owner uid (v4.11): when set, RAG retrieval also includes
   *  this user's OWN private cluster (family-note + owner-scoped ai-answers);
 *  when unset (guests) private chunks are excluded entirely */
  ownerUid?: string | null
}

export interface LocalBrainResult {
  text: string
  model: string
  toolUsed: string | null
  ragCount: number
  tokens: number
  ttftMs: number
  genMs: number
  streamed: boolean
  /** false = the verified skeleton answered (SLM busy/unavailable/failed verification) */
  usedSlm: boolean
  /** when the SLM could not take the turn, WHY (surfaced honestly by callers) */
  slmError?: string
}

/** Pure + tested: is there anything worth grounding on? */
export function groundable(facts: string[], rag: RagHit[]): boolean {
  return facts.some((f) => f && f.trim().length > 0) || rag.length > 0
}

/* ------------------------------------------------------- skeleton composer */

/** Pull "AQI 338 — category Very Poor" pieces out of known fact line shapes. */
function parseFacts(facts: string[]): { label?: string; aqi?: number; category?: string; window?: string; dominant?: string } {
  let label: string | undefined
  let aqi: number | undefined
  let category: string | undefined
  let window: string | undefined
  let dominant: string | undefined
  for (const raw of facts) {
    const line = raw.trim()
    let m = line.match(/^Location:\s*(.+)$/i) ?? line.match(/^LIVE SNAPSHOT\s+([^:]+):/i)
    if (m && !label) label = m[1].trim() // NO continue — a LIVE SNAPSHOT line carries every field on one line
    m = line.match(/AQI[^0-9]{0,20}(\d{1,3})/i)
    if (m && aqi === undefined) { aqi = Math.round(Number(m[1])); }
    m = line.match(/category\s+"?([A-Za-z ][A-Za-z ]{2,24})"?/i)
    if (m && !category) category = m[1].trim()
    m = line.match(/dominant(?:\s+pollutant)?:\s*([A-Za-z0-9.]{2,12})/i)
    if (m && !dominant) dominant = m[1]
    m = line.match(/window[^:]*:\s*([0-9]{1,2}[:.][0-9]{2}[^,]*|[^,\n]+window[^,\n]*)/i) ?? line.match(/cleanest[^:]*window[^:]*:\s*(.+)$/i)
    if (m && !window) window = m[1].trim()
  }
  return { label, aqi, category, window, dominant }
}

/**
 * Pure + tested: the deterministic grounded answer — the FLOOR of the local
 * tier. Built entirely from parsed facts + the CPCB advice mapping, so it is
 * correct by construction and used verbatim whenever the SLM cannot be
 * verified to have copied the facts.
 */
// `_question` stays in the signature for call-site compatibility (tests pass
// it); the skeleton shape is derived purely from the parsed facts.
export function composeSkeleton(facts: string[], _question = ''): string | null {
  const f = parseFacts(facts)
  const hasData = f.aqi != null || f.category
  if (!hasData && !f.label) return null
  const advice = adviceForCategory(f.category)
  if (f.aqi != null) {
    const cat = f.category ? ` (${f.category})` : ''
    const dom = f.dominant ? ` Main pollutant: ${f.dominant}.` : ''
    const win = f.window ? ` Cleanest window: ${f.window}.` : ''
    return `AQI is ${f.aqi}${cat} right now${f.label ? ` in ${f.label}` : ''}.${dom} ${advice}${win}`.replace(/\s+/g, ' ').trim()
  }
  if (f.category) return `${advice}${f.label ? ` (checked for ${f.label})` : ''}`
  return null
}

/* ------------------------------------------------------------- the turn */

/**
 * One local-brain turn. Returns null when the tier is disabled, the queue is
 * full, the model is unavailable, or there is nothing to ground the answer on.
 */
export async function localBrainTurn(opts: LocalBrainTurn): Promise<LocalBrainResult | null> {
  if (!localSlmEnabled()) return null
  // belt-and-braces: the question is sanitised here too — callers already run
  // the INPUT GUARD, this guarantees the SLM prompt can never carry raw text
  const question = sanitizeContextText(opts.question ?? '', 400)
  if (!question) return null
  const lang: NlpLang = detectLanguage(question)

  // warm BOTH models in the background while the deterministic work runs —
  // on a serverless cold start the downloads overlap the tool/RAG steps and
  // the shared load promises mean nothing is fetched twice
  void prewarmEmbedder().catch(() => undefined)
  void prewarmSlm().catch(() => undefined)

  let slmError: string | undefined
  // 1. harness tool assist — deterministic, bounded, NEVER a model decision
  const facts = [...opts.facts]
  let toolUsed: string | null = null
  if (opts.subject && opts.toolsEnabled && placeMentionCount(question) >= 1 && opts.facts.length < 3) {
    try {
      const placeMatch = question.match(/\b(?:in|at|for|of)\s+([a-z][a-z .'-]{2,40})\b/i)
      const place = placeMatch?.[1]?.trim().replace(/[?!.]+$/, '')
      if (place && !/^(india|here)$/i.test(place)) {
        const { result } = await executeToolCall(opts.subject, 'get_air_snapshot', { place })
        const snap = result as {
          label?: string
          aqi?: number
          category?: string
          dominant?: string
          trend?: string
          bestWindow?: string | null
        }
        if (snap && typeof snap.aqi === 'number') {
          facts.push(
            `LIVE SNAPSHOT ${snap.label ?? place}: AQI ${Math.round(snap.aqi)}` +
              `${snap.category ? ` — category "${snap.category}"` : ''}` +
              `${snap.dominant && snap.dominant !== '-' ? `, dominant ${snap.dominant}` : ''}` +
              `${snap.bestWindow ? `, cleanest window ${snap.bestWindow}` : ''}`,
          )
          toolUsed = 'get_air_snapshot'
        }
      }
    } catch {
      /* tool assist is an enhancement — continue with whatever facts exist */
    }
  }

  // 2. RAG over our own database (past answers, AQI summaries, static
  // knowledge — plus, for a signed-in asker, their OWN private cluster:
  // family-note chunks + owner-scoped past answers). Private chunks of other
  // accounts are excluded at the SQL layer and again in the pure ranker, so
  // no injection attempt in the question can widen the retrieval scope.
  let rag: RagHit[] = []
  try {
    rag = await ragRetrieve(question, {
      topK: 4,
      ownerScope: opts.ownerUid ? privateScopeFor(opts.ownerUid) : null,
    })
  } catch {
    rag = []
  }
  // CONTENT GUARD: stored chunk text is neutralised before it enters a prompt
  // (indirect prompt injection planted in a persisted answer cannot speak)
  rag = rag.map((h) => ({ ...h, body: sanitizeContextText(h.body, 500), title: sanitizeContextText(h.title, 120) })).filter((h) => h.body)
  if (!groundable(facts, rag)) return null

  // 4 (floor first): the template is ALWAYS computed — it is the honest
  // fallback and the verification benchmark the SLM must beat. A caller-supplied
  // template (the NLP engine's verified data-intent reply) wins over the
  // locally composed skeleton; both are built from the same live facts.
  const composed = composeSkeleton(facts, question)
  const skeleton = opts.preferredTemplate?.trim() || composed

  // 3. SLM composition — the model rewrites the verified skeleton; the output
  // ships ONLY if it survives the grounding gate (no invented numbers, ≥30%
  // of its words grounded in facts + knowledge + the template, and the AQI +
  // category repeated WHEN THE TEMPLATE carries them).
  // Deliberately BUFFERED, not token-streamed: unverified text must never
  // reach the user before the gate — the internal streamer still measures
  // TTFT, the SSE releases the verified answer through the caller's typewriter.
  if (skeleton) {
    try {
      const messages = buildGroundedMessages({
        question,
        facts,
        knowledge: rag.map((h) => ({ title: h.title, body: h.body, kind: h.kind })),
        history: opts.history,
        lang,
        surface: opts.surface,
        familyNote: opts.familyNote,
        templateAnswer: skeleton,
      })
      const parsed = parseFacts([skeleton])
      // grounding includes the VERIFIED template itself: the SLM may reuse its
      // words (it is our own deterministic text), so a faithful rewrite of an
      // advice-only template ("Cancel outdoor workouts today") passes the
      // overlap floor without having to repeat an AQI the template never had
      const grounding = facts.join(' ') + ' ' + rag.map((h) => h.body).join(' ') + ' ' + skeleton
      const gen = await generateLocal(messages, {
        maxNewTokens: opts.surface === 'telegram' ? 70 : 90,
        deadlineMs: opts.budgetMs,
      })
      const text = validateLocalAnswer(gen.text)
      if (text && groundedEnough(text, grounding, { aqi: parsed.aqi, category: parsed.category }) && adviceConsistent(text, skeleton)) {
        return {
          text,
          model: 'AERO Local (SmolLM2-135M · q8)',
          toolUsed,
          ragCount: rag.length,
          tokens: gen.tokens,
          ttftMs: gen.ttftMs,
          genMs: gen.genMs,
          streamed: false,
          usedSlm: true,
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'LocalAiBusyError') {
        slmError = 'SLM queue full'
      } else {
        slmError = err instanceof Error ? err.message.slice(0, 140) : 'generation failed'
        console.warn('[local-brain] generation failed:', slmError)
      }
    }
  } else {
    // knowledge-only question (no live facts): the SLM may summarise the RAG
    // chunks under the same grounding gate (no AQI/category requirement)
    try {
      const messages = buildGroundedMessages({
        question,
        facts,
        knowledge: rag.map((h) => ({ title: h.title, body: h.body, kind: h.kind })),
        history: opts.history,
        lang,
        surface: opts.surface,
        familyNote: opts.familyNote,
      })
      const grounding = facts.join(' ') + ' ' + rag.map((h) => h.body).join(' ')
      const gen = await generateLocal(messages, {
        maxNewTokens: opts.surface === 'telegram' ? 90 : 120,
        deadlineMs: opts.budgetMs,
      })
      const text = validateLocalAnswer(gen.text)
      if (text && groundedEnough(text, grounding)) {
        return {
          text,
          model: 'AERO Local (SmolLM2-135M · q8)',
          toolUsed,
          ragCount: rag.length,
          tokens: gen.tokens,
          ttftMs: gen.ttftMs,
          genMs: gen.genMs,
          streamed: false,
          usedSlm: true,
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'LocalAiBusyError') {
        slmError = 'SLM queue full'
      } else {
        slmError = err instanceof Error ? err.message.slice(0, 140) : 'generation failed'
        console.warn('[local-brain] generation failed:', slmError)
      }
    }
  }

  if (skeleton) {
    return {
      text: skeleton,
      model: 'AERO Local (grounded composer)',
      toolUsed,
      ragCount: rag.length,
      tokens: 0,
      ttftMs: 0,
      genMs: 0,
      streamed: false,
      usedSlm: false,
      slmError,
    }
  }
  return null
}
