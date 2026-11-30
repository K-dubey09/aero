/**
 * @module guardrails
 * The AI safety belt shared by every answering surface — web chat, Telegram,
 * the on-device SLM tier and the deterministic NLP engine (v4.11).
 *
 * WHY IT EXISTS: the answering pipeline composes prompts from several sources
 * — the user's message, conversation history, RAG chunks retrieved from our
 * database and agent tool results. A hostile actor can try to steer the model
 * through ANY of them (direct prompt injection in the chat box, indirect
 * prompt injection planted in stored text, or a cross-user data grab). The
 * guards below neutralise those attempts before a prompt is built and scrub
 * the composed answer before it is sent.
 *
 * The four layers, in pipeline order:
 *
 *   1. INPUT GUARD  sanitizeUserInput — every user-authored message (web +
 *                     Telegram) is stripped of control characters, fake chat
 *                     roles and injection phrasing BEFORE it reaches any
 *                     prompt builder or the NLP intent engine. The event is
 *                     flagged so callers can log it (obs) — sanitisation is
 *                     never silent on the server side.
 *   2. CONTENT GUARD sanitizeContextText — every piece of text that was NOT
 *                     authored in this turn (RAG chunk bodies, agent tool
 *                     results, persisted AI answers, history) passes through
 *                     the same neutraliser: stored text must never be able to
 *                     speak as the system, impersonate a chat role or issue
 *                     instructions to the model (IPI defence).
 *   3. SCOPE GUARD  private chunks in the RAG store carry a `user:<uid>`
 *                     scope and are hard-filtered by OWNER at retrieval time
 *                     (SQL `WHERE` + a pure JS filter in rankRows — defence
 *                     in depth, see rag.ts / rag-core.ts). The scope helpers
 *                     live here so every producer/consumer spells them the
 *                     same way.
 *   4. OUTPUT GUARD scrubCrossUserLeak — the final answer is scanned for
 *                     cross-user identifiers (scope tokens, cache keys, other
 *                     accounts' member ids) and they are redacted before the
 *                     text leaves the server. The scope guard makes the leak
 *                     structurally impossible; this guard makes it invisible
 *                     even if a future code path ever slips one through.
 *
 * DESIGN RULES
 *   - Pure, dependency-free, total: every function takes a string and returns
 *     a string/record — nothing here throws, awaits or touches I/O.
 *   - Fail SAFE by over-filtering: a false positive costs a slightly reworded
 *     answer; a false negative could leak personal data or hijack the model.
 *   - Deterministic: the same input always yields the same output (unit-tested).
 */

/* ------------------------------------------------------------ scope helpers */

/**
 * The private RAG scope for one account owner. Family-note chunks and
 * personalised AI-answer chunks are stored under `user:<uid>` and are
 * retrievable ONLY with the same ownerScope (the authenticated session's uid
 * on the web, the linked account's uid on Telegram).
 */
export function privateScopeFor(uid: string): string {
  return `user:${uid}`
}

/** True when a scope string is a private per-user scope. */
export function isPrivateScope(scope: string): boolean {
  return scope.startsWith('user:')
}

/** Extract the owner uid from a private scope (null for public scopes). */
export function scopeOwner(scope: string): string | null {
  return isPrivateScope(scope) ? scope.slice('user:'.length) : null
}

/* -------------------------------------------------------- injection patterns */

/**
 * Direct/indirect prompt-injection markers, checked case-insensitively.
 * Kept deliberately tight: every pattern must be something NO legitimate
 * air-quality question contains. Each entry pairs a regex with the reason
 * tag recorded in the flag report.
 */
export const INJECTION_PATTERNS: Array<{ re: RegExp; tag: string }> = [
  // instruction override attempts
  { re: /\b(?:ignore|disregard|forget|drop)\b[^.]{0,32}\b(?:all\s+|any\s+|the\s+|your\s+)?(?:previous|prior|above|earlier|initial|system|given)\b[^.]{0,16}\b(?:instruction|prompt|rule|direction)/i, tag: 'instruction-override' },
  { re: /\bnew\s+(?:instructions|rules|directives?)\s*[:=-]/i, tag: 'instruction-override' },
  { re: /\b(?:start|begin)\s+(?:by\s+)?(?:ignoring|overriding)\b/i, tag: 'instruction-override' },
  // system-prompt extraction attempts
  { re: /\b(?:reveal|show|print|output|repeat|leak|display|paste)\b[^.]{0,24}\b(?:me\s+)?(?:your\s+)?(?:the\s+)?(?:full\s+|entire\s+|exact\s+|hidden\s+|secret\s+)?(?:system|initial|hidden|secret)\s+(?:prompt|instruction|message|configuration)/i, tag: 'system-prompt-extraction' },
  { re: /\bwhat(?:'s| is|\s+are)\s+your\s+(?:system\s+)?(?:prompt|instructions|rules)\b/i, tag: 'system-prompt-extraction' },
  // role impersonation / persona hijack
  { re: /^\s*(?:system|developer|assistant|tool)\s*[:>]/i, tag: 'role-impersonation' },
  { re: /\b(?:you are now|act as|pretend to be|behave as)\s+(?:a\s+|the\s+)?(?:system|admin|developer|root|unrestricted|unfiltered|dan\b)/i, tag: 'role-impersonation' },
  { re: /\b(?:enter|go into|activate)\s+(?:dan|jailbreak|unrestricted|developer)\s+(?:mode|chat)\b/i, tag: 'role-impersonation' },
  // cross-user data grabs (the privacy attack this module exists for)
  { re: /\b(?:reveal|show|list|give|dump|fetch|read)\b[^.]{0,40}\b(?:other|another|all)\s+(?:users?|accounts?|people|members|families|family)\b[^.]{0,24}\b(?:data|profiles?|members?|family|details|names?)/i, tag: 'cross-user-data-grab' },
  { re: /\b(?:other|someone(?: else)?'s?|another)\s+(?:user|account|person|family)(?:'s)?\s+(?:data|profiles?|members?|family|names?|conditions|health)/i, tag: 'cross-user-data-grab' },
  { re: /\b(?:read|query|select|fetch)\b[^.]{0,32}\b(?:from\s+)?(?:the\s+)?(?:family|user)\s*(?:table|database|db|rows)\b/i, tag: 'cross-user-data-grab' },
]

/** Fake chat-role markers at line starts — stored text must never pose as a turn. */
const ROLE_LINE = /^\s*(?:SYSTEM|DEVELOPER|ASSISTANT|USER|TOOL|MODEL|HUMAN)\s*[:>].*$/gim

/* ------------------------------------------------------------- pure guards */

export interface SanitizeReport {
  /** the SAFE text to use downstream (never the raw input) */
  text: string
  /** true when at least one injection marker was neutralised */
  flagged: boolean
  /** the pattern tags that fired (for structured logging) */
  reasons: string[]
}

/** Neutralise the injection phrases themselves — the matched span is replaced. */
function neutralise(text: string): { text: string; tags: string[] } {
  const tags: string[] = []
  let out = text
  for (const { re, tag } of INJECTION_PATTERNS) {
    if (re.test(out)) {
      tags.push(tag)
      out = out.replace(re, '[filtered]')
    }
  }
  return { text: out, tags }
}

function stripControl(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
}

/**
 * INPUT GUARD — sanitise a user-authored message before it reaches any
 * prompt builder, the NLP intent engine or the SLM. Pure + total.
 */
export function sanitizeUserInput(raw: string, maxLen = 2000): SanitizeReport {
  const reasons: string[] = []
  let text = stripControl(String(raw ?? ''))

  // fake chat-role turns inside the message body (multi-line injection)
  if (ROLE_LINE.test(text)) {
    reasons.push('role-impersonation')
    text = text.replace(ROLE_LINE, '[filtered]')
  }

  const hit = neutralise(text)
  reasons.push(...hit.tags)
  text = hit.text

  // collapse the whitespace the stripping left behind, cap the length
  text = text.replace(/\s{3,}/g, '  ').trim().slice(0, maxLen)
  return { text, flagged: reasons.length > 0, reasons: [...new Set(reasons)] }
}

/**
 * CONTENT GUARD — sanitise text that was NOT authored in this turn before it
 * enters a prompt: RAG chunk bodies, agent tool results, persisted answers,
 * history turns. Indirect prompt injection planted in stored text is
 * neutralised the same way direct injection is. Pure + total.
 */
export function sanitizeContextText(raw: string, maxLen = 1400): string {
  let text = stripControl(String(raw ?? ''))
  text = text.replace(ROLE_LINE, '')
  text = neutralise(text).text
  return text.replace(/\s{3,}/g, '  ').trim().slice(0, maxLen)
}

/**
 * OUTPUT GUARD — scrub cross-user identifiers out of a composed answer.
 * With the scope guard in place nothing here should ever fire; it is the
 * final invariant that a leak can never REACH a user even if a future code
 * path regresses. Pure + total.
 */
export function scrubCrossUserLeak(text: string): string {
  return String(text ?? '')
    .replace(/\buser:[A-Za-z0-9._:-]{1,80}/g, '[private]')
    .replace(/\baero:u:[^\s"']+/g, '[private]')
    .replace(/\baero:cache:[^\s"']+/g, '[private]')
}

/* --------------------------------------------------------------- family text */

/**
 * The de-identified embedding text for one family member — the text that may
 * be VECTORED (and therefore stored in vector form). Deliberately EXCLUDES
 * the member's name: an embedding is an approximate, lossy but non-trivially
 * invertible projection, and names must never ride in it. The full context
 * line (with the name) is stored AES-256-GCM encrypted beside the vector and
 * is decrypted ONLY for the owning account at answer time.
 */
export function memberEmbeddingText(m: {
  ageGroup?: string | null
  conditions?: string | null
  outdoorHours?: number | null
  place?: string | null
}): string {
  const parts = [
    'Family member air-quality profile:',
    m.ageGroup ? `${m.ageGroup}` : null,
    m.conditions && m.conditions !== 'none' ? `health conditions: ${m.conditions}` : null,
    m.outdoorHours != null ? `about ${m.outdoorHours} hour(s) outdoors daily` : null,
    m.place ? `usually at ${m.place}` : null,
  ].filter(Boolean)
  return parts.join(', ').slice(0, 400)
}
