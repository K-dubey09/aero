/**
 * @module local-ai/verify
 * The verification gate for locally generated answers: plain-text validation
 * with markdown/refusal/lead-in stripping and bounded length
 * (validateLocalAnswer), the no-invented-numbers hallucination gate, and
 * groundedEnough — the FULL acceptance test (number fidelity, ≥30% grounding
 * vocabulary overlap, mandatory AQI/category echo). Pure + tested; a failed
 * gate means the caller falls back to the deterministic skeleton.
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
