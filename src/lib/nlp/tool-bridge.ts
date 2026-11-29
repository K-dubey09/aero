/**
 * @module nlp/tool-bridge
 * The deterministic TOOL BRIDGE: maps free-text settings requests to agent
 * tool plans (nlpToolPlan) and renders the human confirmation from the actual
 * tool result (nlpToolConfirm). No AI model involved — conservative, unambiguous
 * patterns only; fuzzy asks fall through to the intent engine. This is what
 * keeps agentic features alive at zero AI quota, on web and Telegram.
 */

import type { NlpLang } from './types'

export interface NlpToolPlan {
  /** agent tool name — must exist in the executor switch */
  tool: 'set_alert_threshold' | 'set_alerts_enabled' | 'set_home_location' | 'set_brain_mode' | 'set_tools_enabled' | 'reset_memory'
  args: Record<string, unknown>
  /** short verb phrase for confirmations ("Alert threshold set to AQI 150") */
  label: string
}

const TOOL_NUMBER_RE = /\b(\d{2,3})\b/
const TOOL_ON_RE = /\b(on|enable|enabled|start|chalu|challu|shuru|on\s*kar|lagao|lagau|kar\s*do|kardo)\b/i
const TOOL_OFF_RE = /\b(off|disable|disabled|stop|band|mat|off\s*kar|hatao|band\s*kar)\b/i
const TOOL_MODE_WORD_RE = /\b(mode|brain|engine|model|system|dimaag)\b/i
const TOOL_RESET_RE = /\b(reset|clear|forget|bhool|bhula)\b/i
const TOOL_TOOLS_RE = /\b(tools?|agentic|agent\s*(mode|access|power)|tool\s*access)\b/i

/** Home/location change verbs + objects — BOTH orders ("set my home to X", "location X kar do"). */
const HOME_VERB_OBJ_RE = /\b(set|change|update|save|switch|move|badal|badlo)\b[^.?!]{0,32}\b(home|location|area|place|ghar|shehar|city)\b/i
const HOME_OBJ_VERB_RE = /\b(home|location|area|place|ghar|shehar|city)\b[^.?!]{0,32}\b(kar|kardo|banao|set|badal|badlo)\b/i

function isHomeChange(t: string): boolean {
  return HOME_VERB_OBJ_RE.test(t) || HOME_OBJ_VERB_RE.test(t)
}

/** Threshold/limit phrases — the number must be present for the plan to fire. */
const LIMIT_RE = /\b(threshold|limit|seema|maarg|alert\s*limit|alert\s*level)\b/i

/**
 * Map a free-text settings request to a tool plan, or null when the text is
 * not an unambiguous write request. Pure.
 */
export function nlpToolPlan(text: string): NlpToolPlan | null {
  const t = (text ?? '').trim()
  if (!t || t.startsWith('/')) return null // slash commands are handled by the command layer

  // 1. reset memory — "reset our chat", "forget everything", "memory clear karo"
  if (TOOL_RESET_RE.test(t) && /\b(chat|memory|history|conversation|baat|baatein|sab\s*kuch|everything)\b/i.test(t)) {
    return { tool: 'reset_memory', args: {}, label: 'Conversation memory cleared' }
  }

  // 2. brain mode — "switch to gemini", "nlp mode karo", "use the ai agent", "auto mode"
  if (TOOL_MODE_WORD_RE.test(t) || /\b(use|switch|jaldi|set)\b.{0,16}\b(gemini|nlp|ai|agent|auto|hybrid)\b/i.test(t)) {
    if (/\b(gemini|ai\b|the\s*agent|agent\s*mode|smart|smartest)\b/i.test(t)) {
      return { tool: 'set_brain_mode', args: { mode: 'gemini' }, label: 'Brain mode set to Gemini agent' }
    }
    if (/\b(nlp|lite|offline|basic|fast\s*mode|simple)\b/i.test(t)) {
      return { tool: 'set_brain_mode', args: { mode: 'nlp' }, label: 'Brain mode set to NLP engine' }
    }
    if (/\b(auto|automatic|hybrid|both|dono|mix|normal)\b/i.test(t)) {
      return { tool: 'set_brain_mode', args: { mode: 'auto' }, label: 'Brain mode set to Auto' }
    }
  }

  // 3. tools switch — "tools off", "enable agent access", "agentic mode band karo"
  if (TOOL_TOOLS_RE.test(t)) {
    if (TOOL_OFF_RE.test(t)) return { tool: 'set_tools_enabled', args: { enabled: false }, label: 'Agent tools disabled' }
    if (TOOL_ON_RE.test(t)) return { tool: 'set_tools_enabled', args: { enabled: true }, label: 'Agent tools enabled' }
  }

  // 4. threshold — MUST contain a number 30-480 (guards against "raise my limit" without one)
  if (LIMIT_RE.test(t)) {
    const m = t.match(TOOL_NUMBER_RE)
    const n = m ? Number.parseInt(m[1], 10) : NaN
    if (Number.isFinite(n) && n >= 30 && n <= 480) {
      return { tool: 'set_alert_threshold', args: { aqi: n }, label: `Alert threshold set to AQI ${n}` }
    }
    // a limit ask without a usable number — route to the alerts_change intent answer
    return null
  }

  // 5. alerts on/off — "alerts off", "notifications chalu karo"
  if (/\b(alerts?|notifications?|alerts\s*bell|bell)\b/i.test(t)) {
    if (TOOL_OFF_RE.test(t)) return { tool: 'set_alerts_enabled', args: { enabled: false }, label: 'Alerts turned OFF' }
    if (TOOL_ON_RE.test(t)) return { tool: 'set_alerts_enabled', args: { enabled: true }, label: 'Alerts turned ON' }
  }

  // 6. home location — "set my home to Noida", "location Delhi kar do"
  if (isHomeChange(t)) {
    // order A: verb ... object ... connector ... PLACE ("set my home to Noida Sector 62")
    const m = t.match(/\b(?:to|as|ko|par|mein)\s+([A-Za-z0-9][A-Za-z0-9 .'-]{2,60})$/i)
    if (m) {
      const place = m[1].trim()
      return { tool: 'set_home_location', args: { place }, label: `Home location set to ${place}` }
    }
    // order B (Hinglish): object PLACE verb ("location Delhi kar do")
    const h = t.match(/\b(?:home|location|area|place|ghar|shehar|city)\b\s+([A-Za-z0-9][A-Za-z0-9 .'-]{2,60}?)\s*(?:kar|kardo|banao|badal|badlo|set|change|update)\b/i)
    if (h && h[1].trim()) {
      const place = h[1].trim()
      return { tool: 'set_home_location', args: { place }, label: `Home location set to ${place}` }
    }
    return null // "change my location" without a place — the intent engine guides instead
  }

  return null
}

/**
 * Human confirmation for an executed NLP tool plan. Reads ONLY the tool
 * result (never the plan's hopes): failures come back as honest refusals.
 * Pure + exported for tests. `hi` mirrors the user's language.
 */
export function nlpToolConfirm(plan: NlpToolPlan, result: unknown, lang: NlpLang, surface: 'web' | 'telegram'): string {
  const hi = lang === 'hinglish'
  const r = (result ?? {}) as { ok?: boolean; error?: string; threshold?: number; alertsEnabled?: boolean; home?: string; mode?: string; toolsEnabled?: boolean; persisted?: boolean }
  const notSaved = r.persisted === false
  const saveNote = notSaved
    ? hi
      ? ' (Note: abhi database tak save nahi ho paya — thodi der mein phir set kar lena.)'
      : ' (Note: it could not be saved to the database this second — try again in a few seconds.)'
    : ''

  if (r.ok !== true) {
    const why = typeof r.error === 'string' && r.error.trim() ? r.error.trim() : 'the change did not go through'
    const hint =
      surface === 'telegram'
        ? hi
          ? ' Try: /alerts on|off, /threshold <n>, /location <place>, /mode gemini|nlp|auto, /tools on|off.'
          : ' Commands that always work: /alerts on|off, /threshold <n>, /location <place>, /mode gemini|nlp|auto, /tools on|off.'
        : hi
          ? ' Web par bell menu aur Health tab se bhi settings badal sakte ho.'
          : ' On the web, the bell menu and the Health tab cover the same settings.'
    return hi ? `Wo set nahi ho paya — ${why}.${hint}` : `I could not apply that — ${why}.${hint}`
  }

  switch (plan.tool) {
    case 'set_alert_threshold':
      return hi
        ? `Done — alert limit AQI ${r.threshold} set. ${saveNote}`
        : `Done — your alert threshold is now AQI ${r.threshold}.${saveNote}`
    case 'set_alerts_enabled':
      return r.alertsEnabled
        ? hi
          ? `Alerts ON${saveNote} — limit cross hote hi message aa jayega.`
          : `Alerts are ON now.${saveNote} I will message when your limit is crossed.`
        : hi
          ? `Alerts band kar diye.${saveNote}`
          : `Alerts are switched off.${saveNote}`
    case 'set_home_location':
      return hi
        ? `Home set: ${r.home}.${saveNote}`
        : `Home location set: ${r.home}.${saveNote}`
    case 'set_brain_mode':
      return r.mode === 'nlp'
        ? hi
          ? `Brain mode ab NLP hai (offline, zero quota, instant)${saveNote}. Gemini par wapas aana ho to "gemini mode" bol dena.`
          : `Brain mode is now NLP — offline, zero quota, instant answers${saveNote}. Say "gemini mode" any time to switch back.`
        : r.mode === 'gemini'
          ? hi
            ? `Brain mode ab Gemini agent hai${saveNote} — tools ke saath live fetch aur settings writes.`
            : `Brain mode is now the Gemini agent${saveNote} — tool-using live fetches and settings writes.`
          : hi
            ? `Brain mode ab Auto hai${saveNote} — Gemini agent, aur ho na paye to NLP turant sambhalsega.`
            : `Brain mode is now Auto${saveNote} — the Gemini agent answers, with the NLP engine as instant fallback.`
    case 'set_tools_enabled':
      return r.toolsEnabled
        ? hi
          ? `Agent tools ON${saveNote} — live fetch aur settings changes ab chalenge.`
          : `Agent tools are ON${saveNote} — live fetches and settings changes work again.`
        : hi
          ? `Agent tools OFF${saveNote} — ab sirf conversation, koi fetch ya write nahi.`
          : `Agent tools are OFF${saveNote} — conversation only from now, no fetches or writes.`
    case 'reset_memory':
      return hi ? 'Yaadasht clear — nayi shuruaat.' : 'Memory cleared — fresh start.'
    default:
      return hi ? 'Ho gaya.' : 'Done.'
  }
}
