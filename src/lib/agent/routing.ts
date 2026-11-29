/**
 * @module agent/routing
 * The hybrid Telegram routing policy (pure, exported for tests): simple asks
 * hit the deterministic fast-path in <200 ms, everything it cannot answer —
 * comparisons, forecasts, predictions, write actions, multi-place asks — goes
 * to the agent. The user's control-plane overrides come first (brainMode), and
 * with tools disabled write-action asks degrade to the fast-path. Also the
 * mentionsOtherLocation cache-bypass signal.
 */

import { CITIES } from '../aqi'
import { classifyIntent, type NlpIntent } from '../nlp-chat'
import { matchedCityKeys, placeMentionCount } from './place'

/**
 * Intents the deterministic fast-path handles well (instant, zero quota):
 * everything else — comparisons, forecasts, open questions, actions — goes to
 * the agent. Exported + pure so tests pin the hybrid policy.
 */
const FAST_INTENTS = new Set<NlpIntent>([
  'greeting',
  'thanks',
  'capabilities',
  'aqi_now',
  'mask',
  'definition',
  'plants',
  'explain_air',
  'health_effects',
  'outdoor_activity',
  'family_kids',
  'asthma_condition',
  'indoor_purifier',
  'ventilation_window',
  'travel_commute',
  'tips_general',
  'off_topic',
  // v2 read-only intents — every one answers instantly from context/statics
  'alerts_status',
  'settings_help',
  'engine_mode',
  'who_guideline',
  'aqi_scale',
  'pollutants_info',
  'weather_impact',
  'sources_general',
  'school_day',
  'pregnancy',
  'bye',
])

/** Does the message ask to CHANGE something? (write-action verbs + objects) */
const ACTION_RE =
  /\b(set|change|update|turn|switch|make|keep|put)\b[^.?!]{0,40}\b(alert|alerts|notification|location|home|threshold|limit)\b|\b(alerts?|notifications?)\b\s*(on|off)\b|\b(remind|schedule)\b/i.test.bind(
    /\b(set|change|update|turn|switch|make|keep|put)\b[^.?!]{0,40}\b(alert|alerts|notification|location|home|threshold|limit)\b|\b(alerts?|notifications?)\b\s*(on|off)\b|\b(remind|schedule)\b/i,
  )

const COMPARE_RE = /\b(compare|comparison|versus|vs\.?\b|difference between|which (city|one|is) (better|cleaner|worse|dirtier))\b/i

/** Predictive phrasing — needs the hourly path only the agent can analyse. */
const CROSS_RE = /\b(cross|exceed|reach|go(ing)? (above|over|beyond)|upar|badhega|badh jayega|cross hogi|cross hoga)\b/i

/** Future-oriented phrasing — forecasts beat the generic fast-path replies. */
const FUTURE_RE = /\b(will|going to|gonna|tomorrow|kal\b|tonight|aaj raat|weekend|later|this evening|hoga|hogi|honge|barhega|ghatega)\b/i
/**
 * Hybrid Telegram routing: simple asks hit the deterministic fast-path in
 * <200 ms (quota-free); everything the fast-path cannot do goes to the agent.
 * The user's control-plane overrides come first (brainMode = 'nlp' keeps
 * EVERYTHING on the quota-free path; 'gemini' sends everything to the agent),
 * and with tools disabled, write-action asks fall back to the fast-path where
 * the NLP engine answers honestly instead of a tool-less agent guessing.
 * Exported + pure for tests.
 */
export function routeTelegram(text: string, brainMode: 'auto' | 'gemini' | 'nlp' = 'auto', toolsEnabled = true): 'fast' | 'agent' {
  if (brainMode === 'nlp') return 'fast'
  if (brainMode === 'gemini') return 'agent'
  const t = (text ?? '').trim()
  if (!t) return 'fast'
  if (t.length > 200) return toolsEnabled ? 'agent' : 'fast'
  if (ACTION_RE(t)) return toolsEnabled ? 'agent' : 'fast'
  if (COMPARE_RE.test(t)) return 'agent'
  if (CROSS_RE.test(t) || FUTURE_RE.test(t)) return toolsEnabled ? 'agent' : 'fast'
  if (placeMentionCount(t) >= 2) return 'agent'
  const intent = classifyIntent(t)
  if (!FAST_INTENTS.has(intent)) return toolsEnabled ? 'agent' : 'fast'
  return 'fast'
}

/**
 * True when the question asks about a place OTHER than the context's home
 * location — such questions must bypass stale first-turn caches that were
 * written before the agent existed (they would answer "I can only analyse
 * <home>" forever).
 */
export function mentionsOtherLocation(text: string, homeLabel?: string | null): boolean {
  if (COMPARE_RE.test(text)) return true
  const home = (homeLabel ?? '').toLowerCase().split(',')[0].trim()
  // resolve the home label to its city id ("Delhi" home label → id "delhi")
  let homeId: string | null = null
  if (home) {
    for (const c of CITIES) {
      if (c.id === home || c.name.toLowerCase() === home) {
        homeId = c.id
        break
      }
    }
  }
  for (const id of matchedCityKeys(text)) {
    if (homeId && id === homeId) continue
    return true
  }
  return false
}
