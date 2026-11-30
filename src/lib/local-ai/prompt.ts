/**
 * @module local-ai/prompt
 * The grounded prompt contract for the 135M SLM: few-shot chat-message
 * building (buildGroundedMessages) with a skeleton-REWRITE path (demonstrated
 * draft→rewrite pairs + a MUST INCLUDE slot list) and a FACTS→ANSWER path
 * (demonstrated pair, last-2-turn history), plus adviceConsistent — the
 * safety gate that forces the skeleton's ADVICE direction to survive the
 * rewrite. Small models copy patterns; everything here is pattern-first.
 */

import type { NlpLang } from '../nlp-chat'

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
 *
 * v4.10 CONTRADICTION GUARD: a tiny model can smuggle the keyword in while
 * NEGATING it — "the N95/FFP2 masks do not stop PM2.5", "PM2.5 is not a
 * concern", "the air is clean" all pass the naive keyword scan while flipping
 * the advice at Very Poor air. When the skeleton is advisory-negative, such
 * sentences now fail the gate. False rejections are SAFE by design: the
 * verified deterministic skeleton answers instead (never less protective).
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

  if (negSkeleton) {
    // 1. negated mask/respirator advice: "masks do not stop/help/work", "no need for a mask"
    if (/\b(?:mask|n95|ffp2|respirator)s?\b[^.]{0,40}?\b(?:not|no|won'?t|will not|can'?t|cannot|don'?t|do not|doesn'?t|does not)\b(?:\s+\w+){0,3}\s+(?:be\s+)?(?:needed|necessary|required|stop|help|work|protect)/.test(a)) return false
    if (/\bno\s+(?:need\s+(?:for|of)\s+(?:a\s+)?(?:mask|n95|respirator)|mask)\b/.test(a)) return false
    // 2. dismissing the pollutant: "PM2.5 is not a concern/issue/problem"
    if (/\bnot\s+(?:a\s+)?(?:concern|issue|problem|worri(?:ed|some)|alarm)\b/.test(a)) return false
    // 3. asserting clean/good air while the skeleton says protect yourself —
    //    a negated positive ("the air is NOT good") must NOT trip this, so the
    //    matched span is checked for negation words before rejecting
    for (const m of a.matchAll(/\bair\b[^.]{0,40}?\b(?:is|feels|seems|looks|smells)\b[^.]{0,24}/g)) {
      const seg = m[0]
      if (/\b(?:clean|fine|good|safe|fresh|healthy|okay|ok|pure)\b/.test(seg) && !/\b(?:not|no|never|hardly|barely|rarely)\b/.test(seg)) return false
    }
  }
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
