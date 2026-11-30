/**
 * @module chat/smart-fallback
 * The LOCAL copilot turn — the DEFAULT answering brain of the web app (v4.4):
 * deterministic harness first, then the on-device SLM. An unambiguous settings
 * request goes through the deterministic tool bridge (the SAME executors the
 * remote agent uses); deterministic intents answer instantly from the live
 * context; open-ended asks reach the SLM tier (harness tool assist + RAG +
 * verified composition, shipping only after the grounding gate). Inputs:
 * subject, history, ChatContext, control-plane settings. Outputs: reply text
 * plus engine/model/SLM telemetry for the meta/done SSE events. The
 * deterministic paths are total; SLM-tier failures degrade to the
 * deterministic answer instead of propagating.
 */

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
import { executeToolCall, readAlertSettings, type AgentSubject } from '@/lib/agent'
import type { LoadedSettings } from '@/lib/user-settings'
import { localBrainTurn } from '@/lib/local-brain'
import { localSlmEnabled } from '@/lib/local-ai'
import { contextLines, type ChatContext } from './context'
import { fallbackReply } from './helpers'

export async function smartFallback(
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
      // the signed-in asker's own private cluster (family-note + owner-scoped
      // answers) is retrievable; guests retrieve public chunks only
      ownerUid: subject.userId,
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
