import { NextRequest } from 'next/server'
import { aiChatStream, aiProviderInfo, resolvedGeminiModel } from '@/lib/ai-provider'
import { getCached, putCached, subtleTtlMs } from '@/lib/ai-cache'
import { readAiEntry, writeAiEntry, aiCacheScope } from '@/lib/ai-store'
import { AI_LIMITS, rateLimitGlobal, subjectKey } from '@/lib/rate-limit'
import { getSessionUser } from '@/lib/auth'
import { sameOriginGuard } from '@/lib/origin-guard'
import { nlpReply, type NlpContext } from '@/lib/nlp-chat'
import { MIN_ANSWER_CHARS } from '@/lib/gemini'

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

const SYSTEM_PROMPT = `You are AERO — the AI copilot of AeroGuard, an advanced air-quality command center for India (PromptWars "Urban Air Quality Assistant" challenge).

PERSONA
- Mission-control copilot: precise, calm, action-first. Slightly warm, never robotic.
- You speak simple English; if the user writes in Hindi or Hinglish, reply in the same Hinglish style with everyday words.

GROUNDING RULES (critical)
- Use ONLY the LIVE DATA block provided in this conversation for numbers. Quote city, AQI, category, pollutant readings, trend, and weather when relevant.
- Never invent readings, forecasts, causes or events. Do NOT claim specific pollution sources (stubble burning, festivals, factories) unless the data mentions them — general meteorology (calm wind traps pollutants, rain washes air) is fine when consistent with the weather data.
- If asked about another city/location, say you can give pinpoint data for any place from the location picker, but only analyse what is in the LIVE DATA.
- If asked something outside air quality / health / weather, gently steer back.

STYLE
- Short and scannable: 2-6 sentences or 3-5 bullets with "-". Never walls of text. No markdown tables, no headings.
- PLAIN TEXT ONLY: never use markdown syntax — no **bold**, no headings, no backticks, no numbered lists. Use plain "-" bullets and plain words.
- Be concrete: N95/FFP2 masks, HEPA purifiers, best time windows, clean-room setup. Indoor plants are NOT effective filters.
- Personalise using the FAMILY block if present (name members explicitly).
- You are a health guide, NOT a doctor: for serious symptoms (severe breathlessness, chest pain, persistent wheeze) advise seeking medical care immediately.`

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
 * NLP copilot reply — used when the model layer is unavailable (no provider,
 * quota cooling down, region-blocked endpoint, network failure). Keeps the
 * chat genuinely useful on zero AI quota: intent detection + live-data grounding.
 */
function smartFallback(history: Array<{ role: string; content: string }>, ctx: ChatContext): string {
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
  }
  return nlpReply(history, nlpCtx) || fallbackReply(ctx)
}

function hashString(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

export async function POST(req: NextRequest) {
  // only the AeroGuard app may spend AI quota here (blocks third-party sites)
  const blocked = sameOriginGuard(req)
  if (blocked) return blocked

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
  const session = getSessionUser(req)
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

  const messages: Array<{ role: string; content: string }> = [
    { role: 'assistant', content: SYSTEM_PROMPT },
    {
      role: 'assistant',
      content:
        (lines.length
          ? `LIVE DATA for this conversation:\n${lines.join('\n')}`
          : 'No live AQI data was provided. Give general advice and suggest picking a location from the command bar.') +
        // family profiles are private per account — nudge guests to sign in
        (!signedIn
          ? '\nNOTE: the user is NOT signed in. If they ask for family-specific advice (kids, parents, patients), tell them to sign in (top-right) and add family members to unlock personalised, per-person guidance.'
          : ''),
    },
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ]

  const lastQuestion = history[history.length - 1].content
  const firstTurn = history.filter((m) => m.role === 'user').length === 1

  // identical first-turn questions are answered instantly from cache once one
  // full answer has been streamed; the cache write happens after the stream
  const chatCacheKey = firstTurn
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

      // fail-fast paths that cost ZERO model quota: no provider configured, or
      // the Gemini governor is cooling down / region-blocked — the NLP copilot
      // answers instantly instead.
      const info = aiProviderInfo()
      if (info.provider === 'none') {
        const reply = smartFallback(messages, ctx)
        if (chatCacheKey && reply.trim()) {
          void writeAiEntry(chatCacheKey, reply, { degraded: true }).catch(() => undefined)
        }
        send({ type: 'meta', provider: 'none', model: 'AERO Lite (NLP)', live: false })
        send({ type: 'delta', text: reply })
        send({ type: 'done', degraded: true, engine: 'nlp', reason: 'no AI provider configured — NLP copilot answering (set GEMINI_API_KEY to upgrade)' })
        controller.close()
        return
      }

      try {
        // resolve the negotiated model so the chip shows what really answers
        const model = info.provider === 'gemini' ? (await resolvedGeminiModel()) || info.model : info.model
        send({ type: 'meta', provider: info.provider, model, live: info.live })
        // corrected when the chain skips a pinned/retired model — the done
        // event carries the model that ACTUALLY answered
        let answeredModel: string | null = null
        for await (const delta of aiChatStream(messages, {
          temperature: 0.7,
          maxTokens: 2048,
          onMeta: (m) => { answeredModel = m.model },
        })) {
          const clean = stripMarkdown(delta)
          if (!clean) continue
          full += clean
          streamed += clean.length
          send({ type: 'delta', text: clean })
        }
        if (streamed === 0) throw new Error('Empty stream')
        // thinking models can burn the whole token budget during reasoning —
        // the visible result is 1-2 orphan words. Treat that as a failure so
        // the catch completes the answer with the grounded NLP copilot
        // instead of leaving a bubble that dies mid-thought.
        if (streamed < MIN_ANSWER_CHARS) {
          throw new Error('Answer was cut before it started (model token budget)')
        }
        // remember the finished answer — identical first-turn questions get it
        // instantly from memory on this instance and from SQLite everywhere else
        if (chatCacheKey && full.trim()) {
          putCached(chatCacheKey, full.trim())
          void writeAiEntry(chatCacheKey, full.trim()).catch(() => undefined)
        }
        send({ type: 'done', degraded: false, model: answeredModel ?? model })
      } catch (err) {
        // provider failure — the NLP copilot keeps the chat useful, and the real
        // reason is surfaced so misconfiguration is never silent
        const reason = err instanceof Error ? err.message : 'AI provider unavailable'
        console.error('[chat] AI degraded:', reason)
        if (streamed === 0) {
          const reply = smartFallback(messages, ctx)
          if (chatCacheKey && reply.trim()) {
            void writeAiEntry(chatCacheKey, reply, { degraded: true }).catch(() => undefined)
          }
          send({ type: 'delta', text: reply })
        } else if (streamed < MIN_ANSWER_CHARS) {
          // orphan 1-2 word bubble — append the real grounded answer below it
          const reply = smartFallback(messages, ctx)
          send({ type: 'delta', text: `\n\n${reply}` })
        } else {
          send({ type: 'delta', text: '\n\n(Connection dipped mid-answer — check the dashboard for the latest numbers.)' })
        }
        send({ type: 'done', degraded: true, engine: 'nlp', reason })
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
