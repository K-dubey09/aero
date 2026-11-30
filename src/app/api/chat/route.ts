/**
 * POST /api/chat — the web app's chat endpoint. PUBLIC FACADE: the request
 * pipeline (origin guard → validation → rate limit → control plane → first-
 * turn answer cache → SSE stream) lives here; the grounding context renders
 * in @/lib/chat/context, pure reply helpers in @/lib/chat/helpers and the
 * default local answering brain (deterministic harness + on-device SLM) in
 * @/lib/chat/smart-fallback. Key inputs: message history + ChatContext.
 * Key outputs: an SSE stream of meta/delta/done events. Failure modes: the
 * legacy remote-agent path degrades into smartFallback on provider errors;
 * every reply is cached only when pure conversational; the stream always
 * closes with a done event.
 */

import { NextRequest } from 'next/server'
import { smoothChunks, aiProviderInfo, resolvedGeminiModel } from '@/lib/ai-provider'
import { getCached, putCached, subtleTtlMs } from '@/lib/ai-cache'
import { readAiEntry, writeAiEntry, aiCacheScope } from '@/lib/ai-store'
import { AI_LIMITS, rateLimitGlobal, subjectKey, clientIp } from '@/lib/rate-limit'
import { getSessionUser } from '@/lib/auth'
import { sameOriginGuard } from '@/lib/origin-guard'
import { MIN_ANSWER_CHARS } from '@/lib/gemini'
import { runAgentTurn, mentionsOtherLocation, type AgentSubject, type AgentTurn } from '@/lib/agent'
import { loadAgentSettings } from '@/lib/user-settings'
import { localSlmEnabled } from '@/lib/local-ai'
import { requestId as reqId, logEvent } from '@/lib/obs'
import { sanitizeUserInput, scrubCrossUserLeak } from '@/lib/guardrails'
import { contextLines, type ChatMessage, type ChatContext } from '@/lib/chat/context'
import { stripMarkdown, hashString } from '@/lib/chat/helpers'
import { smartFallback } from '@/lib/chat/smart-fallback'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// Re-exported for existing type imports — the payload shape lives in
// @/lib/chat/context (pure code motion, same public surface as before).
export type { ChatContext, ChatMessage } from '@/lib/chat/context'

export async function POST(req: NextRequest) {
  const rid = reqId(req)
  const t0 = Date.now()
  // only the AeroGuard app may spend AI quota here (blocks third-party sites)
  const blocked = sameOriginGuard(req)
  if (blocked) {
    logEvent('warn', rid, { route: '/api/chat', status: blocked.status, blocked: true })
    return blocked
  }

  let body: { messages?: ChatMessage[]; context?: ChatContext }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 })
  }

  // INPUT GUARD (v4.11): every user-authored turn is sanitised BEFORE it
  // reaches any prompt builder, the NLP intent engine or the SLM — direct
  // prompt-injection phrasing is neutralised server-side, and the event is
  // logged when it fires. The ORIGINAL history is never used downstream.
  let injectionFlagged = false
  const safeHistory = (body.messages ?? [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-14)
    .map((m) => {
      const g = m.role === 'user' ? sanitizeUserInput(m.content) : { text: m.content, flagged: false, reasons: [] }
      if (g.flagged) injectionFlagged = true
      return { role: m.role, content: g.text }
    })
  const history = safeHistory
  if (!history.length || history[history.length - 1].role !== 'user') {
    return Response.json({ error: 'No user message found' }, { status: 400 })
  }

  // ---- rate limit: per account, or per IP for guests ----
  const session = await getSessionUser(req)
  const gate = await rateLimitGlobal(subjectKey(req, session?.uid, 'chat'), AI_LIMITS.chat)
  if (!gate.ok) {
    return Response.json(
      {
        error: `AERO needs a breather — you've sent ${gate.limit} messages in 5 minutes. Try again in ~${Math.ceil(gate.retryAfterSec / 60)} min.`,
        rateLimited: true,
      },
      { status: 429, headers: { 'Retry-After': String(gate.retryAfterSec) } },
    )
  }

  const ctx = body.context ?? {}
  const lines = contextLines(ctx)
  const signedIn = Boolean(session)
  if (!signedIn) {
    lines.push(
      'NOTE: the user is NOT signed in. Family profiles are private per account — the family_profiles tool will report no members; tell them to sign in (top-right) and add family members to unlock personalised, per-person guidance.',
    )
  }

  // ---- control plane: whose brain answers, and what it may touch ----
  const subject: AgentSubject = {
    kind: 'web',
    id: session?.uid ?? `ip-${clientIp(req)}`,
    signedIn,
    userId: session?.uid ?? null,
  }
  const settings = await loadAgentSettings(subject)

  const lastQuestion = history[history.length - 1].content
  const firstTurn = history.filter((m) => m.role === 'user').length === 1

  // personalised answers are OWNER-PRIVATE (v4.11): the first-turn answer
  // cache key and the RAG chunk both carry a per-account dimension, so a
  // reply grounded in one account's family data can never be served to — or
  // embedded for — another account (or a guest). Guests keep a shared cache:
  // they cannot have family data at all.
  const ownerHash = signedIn ? hashString(`uid:${session?.uid ?? ''}`) : 'guest'
  const personalized = signedIn && Boolean(ctx.members?.length)

  // Questions about OTHER places must bypass the first-turn cache: entries
  // written before the agent existed would forever answer "I can only analyse
  // <home>" — the agent can actually fetch those places now.
  const asksOtherPlace = mentionsOtherLocation(lastQuestion, ctx.location)

  // identical first-turn questions are answered instantly from cache once one
  // full answer has been streamed; the cache write happens after the stream.
  // NLP-mode answers are deterministic — cacheable too — but tool answers
  // never are (they change settings).
  const nlpBrain = settings.brainMode === 'nlp'
  const chatCacheKey = firstTurn && !asksOtherPlace && !nlpBrain
    ? [
        aiCacheScope(), // provider+key fingerprint
        'chat',
        ctx.location ?? 'unknown',
        Math.round((ctx.aqi ?? 0) / 25),
        hashString(lastQuestion.trim().toLowerCase()),
        ownerHash, // per-account cache dimension — no cross-user answer reuse
      ].join(':')
    : null

  if (chatCacheKey) {
    const chatTtl = subtleTtlMs(chatCacheKey, 90 * 60_000, 30 * 60_000) // answers live 1.5-2 h (subtle)
    const hit = getCached<string>(chatCacheKey, chatTtl)
    if (hit && hit.trim()) {
      return Response.json({ reply: scrubCrossUserLeak(hit), cached: true })
    }
    // persistent store — identical first-turn questions answered by any
    // instance (or a previous deployment) are served from our database
    try {
      const stored = await readAiEntry(chatCacheKey, chatTtl, 36 * 60 * 60_000)
      if (stored && stored.source !== 'db-degraded' && stored.text.trim()) {
        putCached(chatCacheKey, stored.text) // promote to memory for the next hit
        return Response.json({ reply: scrubCrossUserLeak(stored.text), cached: true })
      }
    } catch { /* malformed persisted copy — stream below */ }
  }

  // ---- SSE stream ----
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      }
      let streamed = 0
      let full = ''

      const info = aiProviderInfo()
      const slmOn = localSlmEnabled()
      const nlpMode = nlpBrain || info.provider === 'none'
      const nlpReason = nlpBrain
        ? info.provider === 'none'
          ? 'NLP mode selected — no AI provider configured'
          : 'NLP mode selected — the offline engine answers (zero quota)'
        : info.provider === 'none'
          ? 'no AI provider configured — the local brain answers (set GEMINI_API_KEY only for the operator-off fallback)'
          : 'provider cooldown'
      const localReason =
        'answered by the on-device SLM (runtime-downloaded, ~135 MB) grounded by RAG over our own live database — zero remote AI quota'

      // THE answering path (default): deterministic harness + the on-device
      // SLM tier. The remote agent below is reached ONLY when the operator
      // disabled this tier (AERO_LOCAL_SLM=off) — never by user modes.
      if (nlpMode || slmOn) {
        const { text: rawReply, toolUsed, engine, model, usedSlm, slmError, slmAttempted } = await smartFallback(subject, history, ctx, settings)
        // OUTPUT GUARD: cross-user identifiers are scrubbed before anything is streamed
        const reply = scrubCrossUserLeak(rawReply)
        if (chatCacheKey && reply.trim() && !toolUsed) {
          void writeAiEntry(chatCacheKey, reply, { degraded: engine !== 'local-slm' || !usedSlm, ownerUid: personalized ? session?.uid ?? null : null }).catch(() => undefined)
        }
        send({
          type: 'meta',
          provider: engine === 'local-slm' ? 'on-device' : 'none',
          model:
            engine === 'local-slm'
              ? (model ?? 'AERO Local (SLM)')
              : toolUsed
                ? 'AERO Lite (NLP + tool)'
                : 'AERO Lite (NLP)',
          live: false,
          engine,
          mode: settings.brainMode,
          tools: settings.toolsEnabled,
        })
        // release in small deltas like every other path (typewriter) — the
        // SLM answer was verified BEFORE release, so nothing ungrounded ships
        for (const piece of smoothChunks(reply)) {
          const clean = stripMarkdown(piece)
          if (!clean) continue
          full += clean
          streamed += clean.length
          send({ type: 'delta', text: clean })
        }
        logEvent('request', rid, {
          route: '/api/chat',
          durationMs: Date.now() - t0,
          engine,
          toolUsed,
          degraded: engine === 'local-slm' ? false : settings.brainMode !== 'nlp',
          signedIn,
          ...(injectionFlagged ? { injectionFlagged: true } : {}),
        })
        send({
          type: 'done',
          degraded: engine === 'local-slm' ? false : settings.brainMode !== 'nlp',
          engine,
          mode: settings.brainMode,
          tools: settings.toolsEnabled,
          toolUsed,
          reason:
            engine === 'local-slm' && usedSlm
              ? localReason
              : engine === 'local-slm'
                ? slmError
                  ? `the on-device SLM could not take this turn (${slmError}) — the deterministic grounded composer answered from the same facts`
                  : 'the SLM output did not pass the grounding gate — the deterministic grounded composer answered from the same facts'
                : slmOn && !nlpBrain
                  ? slmAttempted
                    ? 'the on-device SLM had nothing to ground on for this turn — the built-in safety reply shipped instead'
                    : 'the deterministic harness answered instantly (intent match) — the on-device SLM composes the open-ended asks'
                  : nlpReason,
        })
        controller.close()
        return
      }

      // the model that ACTUALLY answered (the chip corrects itself via done)
      let answeredModel: string | null = null

      // ---- LEGACY remote agent — reachable ONLY when the operator disabled
      // the on-device tier (AERO_LOCAL_SLM=off) and a provider is configured.
      // Users never land here in the default deployment: every user-facing
      // reply comes from the local brain above, grounded in our own data.
      try {
        // ---- the tool-using loop (kept for the operator-off configuration).
        // The model fetches any Indian place's live data itself, reads family
        // profiles, and applies settings changes; the CONTEXT block keeps the
        // current dashboard location free (zero tool calls for the common ask).
        // With tools disabled (user choice) it answers conversationally.
        const priorTurns: AgentTurn[] = history.slice(0, -1).map((m) => ({ role: m.role, content: m.content }))

        send({
          type: 'meta',
          provider: info.provider,
          model: info.provider === 'gemini' ? (await resolvedGeminiModel()) || info.model : info.model,
          live: info.live,
          agent: true,
          engine: 'agent',
          mode: settings.brainMode,
          tools: settings.toolsEnabled,
        })
        const result = await runAgentTurn({
          subject,
          userText: lastQuestion,
          history: priorTurns,
          contextLines: lines,
          noContext: lines.length === 0,
          callTimeoutMs: 15_000,
          budgetMs: 45_000,
          disableTools: !settings.toolsEnabled,
          onMeta: (m) => { answeredModel = m.model },
        })
        answeredModel = result.model ?? answeredModel

        const answer = scrubCrossUserLeak(stripMarkdown(result.reply))
        if (!answer.trim()) throw new Error('Agent produced an empty answer')
        // "streaming, not chunking": the completed answer is released in small
        // deltas the browser renders progressively
        for (const piece of smoothChunks(answer)) {
          const clean = stripMarkdown(piece)
          if (!clean) continue
          full += clean
          streamed += clean.length
          send({ type: 'delta', text: clean })
        }
        if (streamed < MIN_ANSWER_CHARS) {
          throw new Error('Answer was too short (model token budget)')
        }
        // only PURE conversational answers are cached — tool answers carry
        // live data that belongs to this moment, and identical questions about
        // other places must re-fetch fresh values
        if (chatCacheKey && result.hops === 0 && result.toolsUsed.length === 0 && full.trim()) {
          putCached(chatCacheKey, full.trim())
          void writeAiEntry(chatCacheKey, full.trim(), { ownerUid: personalized ? session?.uid ?? null : null }).catch(() => undefined)
        }
        send({
          type: 'done',
          degraded: false,
          engine: 'agent',
          mode: settings.brainMode,
          tools: settings.toolsEnabled,
          hops: result.hops,
          toolsUsed: result.toolsUsed,
          model: answeredModel,
        })
      } catch (err) {
        // provider failure — the NLP copilot keeps the chat useful, and the real
        // reason is surfaced so misconfiguration is never silent
        const reason = err instanceof Error ? err.message : 'AI provider unavailable'
        console.error('[chat] AI degraded:', reason)
        if (streamed === 0) {
          const { text: rawFallback, engine, model } = await smartFallback(subject, history, ctx, settings)
          const reply = scrubCrossUserLeak(rawFallback)
          if (chatCacheKey && reply.trim()) {
            void writeAiEntry(chatCacheKey, reply, { degraded: true, ownerUid: personalized ? session?.uid ?? null : null }).catch(() => undefined)
          }
          for (const piece of smoothChunks(reply)) {
            const clean = stripMarkdown(piece)
            if (!clean) continue
            streamed += clean.length
            send({ type: 'delta', text: clean })
          }
          send({ type: 'done', degraded: true, engine, mode: settings.brainMode, tools: settings.toolsEnabled, model, reason })
        } else if (streamed < MIN_ANSWER_CHARS) {
          // orphan 1-2 word bubble — append the real grounded answer below it
          const { text: reply } = await smartFallback(subject, history, ctx, settings)
          send({ type: 'delta', text: `\n\n${reply}` })
        } else {
          send({ type: 'delta', text: '\n\n(Connection dipped mid-answer — check the dashboard for the latest numbers.)' })
        }
        send({ type: 'done', degraded: true, engine: 'nlp', mode: settings.brainMode, tools: settings.toolsEnabled, reason })
      } finally {
        controller.close()
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
    },
  })
}
