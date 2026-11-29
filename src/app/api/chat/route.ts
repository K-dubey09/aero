import { NextRequest } from 'next/server'
import { smoothChunks, aiProviderInfo, resolvedGeminiModel } from '@/lib/ai-provider'
import { getCached, putCached, subtleTtlMs } from '@/lib/ai-cache'
import { readAiEntry, writeAiEntry, aiCacheScope } from '@/lib/ai-store'
import { AI_LIMITS, rateLimitGlobal, subjectKey, clientIp } from '@/lib/rate-limit'
import { getSessionUser } from '@/lib/auth'
import { sameOriginGuard } from '@/lib/origin-guard'
import {
  nlpReply,
  nlpToolPlan,
  nlpToolConfirm,
  detectLanguage,
  classifyIntent,
  isRewritableIntent,
  type NlpContext,
  type NlpLang,
} from '@/lib/nlp-chat'
import { localBrainTurn } from '@/lib/local-brain'
import { localSlmEnabled } from '@/lib/local-ai'
import { MIN_ANSWER_CHARS } from '@/lib/gemini'
import {
  runAgentTurn,
  executeToolCall,
  readAlertSettings,
  mentionsOtherLocation,
  type AgentSubject,
  type AgentTurn,
} from '@/lib/agent'
import { loadAgentSettings, type LoadedSettings } from '@/lib/user-settings'
import { requestId as reqId, logEvent } from '@/lib/obs'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

interface ChatMessage { role: 'user' | 'assistant'; content: string }

export interface ChatContext {
  location?: string
  aqi?: number
  category?: string
  dominant?: string
  trend?: string
  bestWindow?: string | null
  weather?: string
  dispersion?: string
  pollutants?: string
  whoNote?: string
  briefing?: string
  activities?: string
  members?: Array<{ name: string; ageGroup: string; conditions: string; outdoorHours?: number; location?: string }>
}

function contextLines(ctx: ChatContext): string[] {
  const lines: string[] = []
  if (ctx.location) lines.push(`Location: ${ctx.location}`)
  if (ctx.aqi != null) lines.push(`Current AQI (CPCB): ${ctx.aqi} — category "${ctx.category ?? 'unknown'}"`)
  if (ctx.dominant) lines.push(`Dominant pollutant: ${ctx.dominant}`)
  if (ctx.pollutants) lines.push(`Readings: ${ctx.pollutants}`)
  if (ctx.whoNote) lines.push(`WHO comparison: ${ctx.whoNote}`)
  if (ctx.weather) lines.push(`Weather now: ${ctx.weather}`)
  if (ctx.dispersion) lines.push(`Atmospheric dispersal: ${ctx.dispersion}`)
  if (ctx.trend) lines.push(`Next-hours trend: ${ctx.trend}`)
  if (ctx.bestWindow) lines.push(`Cleanest 3-hour window ahead: ${ctx.bestWindow}`)
  if (ctx.activities) lines.push(`Activity planner verdicts: ${ctx.activities}`)
  if (ctx.briefing) lines.push(`AI daily briefing (already computed, reuse facts): ${ctx.briefing}`)
  if (ctx.members?.length) {
    lines.push('FAMILY: ' + ctx.members
      .map((m) => `${m.name} (${m.ageGroup}${m.conditions && m.conditions !== 'none' ? `, ${m.conditions.replace(',', ', ')}` : ''}${m.location ? `, at ${m.location}` : ''}${m.outdoorHours != null ? `, ~${m.outdoorHours}h outdoors/day` : ''})`)
      .join('; '))
  }
  return lines
}

/** strip markdown decorations per delta (streaming-safe: deletes leftovers too) */
const stripMarkdown = (s: string) => s.replace(/\*\*|__|#{1,6}\s*|`{1,3}/g, '')

function fallbackReply(ctx: ChatContext): string {
  const aqi = ctx.aqi ?? 0
  const cat = (ctx.category ?? '').toLowerCase()
  return aqi >= 301 || cat.includes('very poor') || cat.includes('severe')
    ? 'Air is at unhealthy levels right now. Keep everyone indoors, run HEPA purifiers, and wear N95 masks if you must step out. If a family member feels breathless or wheezy, contact a doctor.'
    : aqi >= 201 || cat.includes('poor')
      ? 'Air quality is poor today. Shorten outdoor time, use N95 masks outside, and let the family exercise indoors instead.'
      : 'Air quality is manageable today, but sensitive members (children, seniors, asthma) should still limit long outdoor exertion. Check the cleanest window on the dashboard before planning outings.'
}

/**
 * The LOCAL copilot turn — the DEFAULT answering brain of the app (v4.4):
 * deterministic harness first, then the on-device SLM. Used for every mode
 * unless an operator disabled the SLM tier via env (the legacy remote-agent
 * block below serves only that configuration).
 *
 * Flow: an unambiguous settings request goes through nlpToolPlan → the SAME
 * tool executors the remote agent uses → an honest confirmation from the
 * actual tool result; deterministic intents (AQI, compare, forecast, health)
 * answer instantly from the live context.
 *
 * When NO deterministic intent matches, the SLM tier takes the turn: harness
 * tool assist (live snapshot for any named place) + RAG over our own database
 * + the ≤150 MB on-device SLM composing a VERIFIED reply (the answer ships
 * only after the grounding gate; the deterministic skeleton answers otherwise).
 */
async function smartFallback(
  subject: AgentSubject,
  history: Array<{ role: string; content: string }>,
  ctx: ChatContext,
  settings: LoadedSettings,
): Promise<{ text: string; toolUsed: string | null; lang: NlpLang; engine: 'nlp' | 'local-slm'; model?: string; usedSlm?: boolean; slmError?: string; slmAttempted?: boolean }> {
  const last = history[history.length - 1]
  const lang = detectLanguage(last?.content ?? '')

  // deterministic tool bridge (only when the user allows agent tools)
  if (settings.toolsEnabled && last?.content) {
    const plan = nlpToolPlan(last.content)
    if (plan) {
      try {
        const { result } = await executeToolCall(subject, plan.tool, plan.args)
        return {
          text: nlpToolConfirm(plan, result, lang, 'web'),
          toolUsed: plan.tool,
          lang,
          engine: 'nlp',
        }
      } catch {
        // executor threw — fall through to the conversational answer below
      }
    }
  }

  // ground the intent engine with the alert settings (cheap read; never blocks)
  let alerts: NlpContext['alerts'] = undefined
  try {
    const s = (await readAlertSettings(subject)) as {
      alertsEnabled?: boolean
      threshold?: number
      homeLocation?: string | null
      surface?: string
    }
    if (s && typeof s.threshold === 'number') {
      alerts = {
        enabled: Boolean(s.alertsEnabled),
        threshold: s.threshold,
        home: s.homeLocation ?? null,
      }
    }
  } catch { /* alerts info is an enhancement */ }

  const nlpCtx: NlpContext = {
    location: ctx.location,
    aqi: ctx.aqi,
    category: ctx.category,
    dominant: ctx.dominant,
    trend: ctx.trend,
    bestWindow: ctx.bestWindow ?? null,
    weather: ctx.weather,
    dispersion: ctx.dispersion,
    pollutants: ctx.pollutants,
    whoNote: ctx.whoNote,
    activities: ctx.activities,
    members: ctx.members,
    alerts,
    brainMode: settings.brainMode,
    toolsEnabled: settings.toolsEnabled,
    surface: 'web',
  }
  const nlpText = nlpReply(history, nlpCtx)
  const intent = last?.content ? classifyIntent(last.content) : null
  let slmAttempted = false
  // v4.4 SLM-first: DATA/KNOWLEDGE intents build their verified text here and
  // the on-device SLM composes the final reply from it; open-ended / off-topic
  // questions go straight to the tier (RAG knowledge path). Tool writes and
  // pure chat mechanics (greetings, settings reads/writes) stay instant.
  const rewriteable = isRewritableIntent(intent) && Boolean(nlpText)
  const openEnded = !nlpText || intent === 'off_topic'
  if ((rewriteable || openEnded) && localSlmEnabled() && last?.content) {
    slmAttempted = true
    const local = await localBrainTurn({
      subject,
      question: last.content,
      history: history.slice(0, -1),
      facts: contextLines(ctx),
      toolsEnabled: settings.toolsEnabled,
      surface: 'web',
      preferredTemplate: rewriteable ? (nlpText ?? undefined) : undefined,
    })
    if (local?.text) {
      // usedSlm=true → SLM-composed and verified; usedSlm=false → the verified
      // skeleton answered and local.slmError (if any) says why the SLM stood down
      return { text: local.text, toolUsed: local.toolUsed, lang, engine: 'local-slm', model: local.model, usedSlm: local.usedSlm, slmError: local.slmError }
    }
  }
  if (nlpText) return { text: nlpText, toolUsed: null, lang, engine: 'nlp', slmAttempted }
  return { text: fallbackReply(ctx), toolUsed: null, lang, engine: 'nlp', slmAttempted }
}

function hashString(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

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

  const history = (body.messages ?? [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-14)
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
      ].join(':')
    : null

  if (chatCacheKey) {
    const chatTtl = subtleTtlMs(chatCacheKey, 90 * 60_000, 30 * 60_000) // answers live 1.5-2 h (subtle)
    const hit = getCached<string>(chatCacheKey, chatTtl)
    if (hit && hit.trim()) {
      return Response.json({ reply: hit, cached: true })
    }
    // persistent store — identical first-turn questions answered by any
    // instance (or a previous deployment) are served from our database
    try {
      const stored = await readAiEntry(chatCacheKey, chatTtl, 36 * 60 * 60_000)
      if (stored && stored.source !== 'db-degraded' && stored.text.trim()) {
        putCached(chatCacheKey, stored.text) // promote to memory for the next hit
        return Response.json({ reply: stored.text, cached: true })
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
        const { text: reply, toolUsed, engine, model, usedSlm, slmError, slmAttempted } = await smartFallback(subject, history, ctx, settings)
        if (chatCacheKey && reply.trim() && !toolUsed) {
          void writeAiEntry(chatCacheKey, reply, { degraded: engine !== 'local-slm' || !usedSlm }).catch(() => undefined)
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

        const answer = stripMarkdown(result.reply)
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
          void writeAiEntry(chatCacheKey, full.trim()).catch(() => undefined)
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
          const { text: reply, engine, model } = await smartFallback(subject, history, ctx, settings)
          if (chatCacheKey && reply.trim()) {
            void writeAiEntry(chatCacheKey, reply, { degraded: true }).catch(() => undefined)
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
