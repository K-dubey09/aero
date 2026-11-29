/**
 * @module nlp/degraded
 * Honest, still-useful answers for when the live AQI snapshot never arrived:
 * never quotes a number ("AQI 0" is a bug, not a reading), explains the hiccup
 * in one line and gives the level-agnostic advice for the intent. Data-free
 * intents (static guidance, settings introspection, farewells) answer normally;
 * a missing home area is reported as exactly that.
 */

import { place } from './context'
import { type NlpIntent } from './intents'
import type { NlpContext } from './types'

/**
 * Honest, still-useful answers for when the live snapshot never arrived.
 * Never quotes a number ("AQI 0" is a bug, not a reading) — explains the
 * hiccup in one line and gives the level-agnostic advice for the intent.
 */
export function degradedReply(intent: NlpIntent, ctx: NlpContext, hi: boolean): string | null {
  // no home area known — say exactly that, never pretend the network blinked
  // ("I can't reach the live reading" for a location we were never told was WRONG).
  // Data-free intents (static guidance, settings introspection, farewells)
  // answer normally — they never needed a location in the first place.
  const NEEDS_LOCATION = new Set<NlpIntent>([
    'greeting', 'capabilities', 'thanks', 'bye', 'alerts_status', 'engine_mode',
    'settings_help', 'who_guideline', 'aqi_scale', 'pollutants_info', 'sources_general',
  ])
  if (ctx.noLocation && !NEEDS_LOCATION.has(intent)) {
    return hi
      ? `Abhi main aapka home area nahi jaanta — /location <area> bhejo (jaise "/location Crossing Republik"), phir wahan ka live AQI, forecast aur alerts sab yahin chat mein mil jayega.`
      : `I don't have your home area yet — send /location <your area> (like "/location Crossing Republik") and from then on its live AQI, forecast and alerts all work right here in this chat.`
  }
  const loc = place(ctx)
  const dataLine = hi
    ? `Live sensors se reading abhi nahi mil pa rahi ${loc} ke liye — ek minute mein "aqi" phir se poochho, cache refresh ho jayega.`
    : `I can't reach the live reading for ${loc} this second — ask "aqi" again in a minute and I will have the refreshed numbers.`
  switch (intent) {
    case 'greeting':
      return hi
        ? `Namaste! Main AERO hoon. Live data thoda busy hai is seconds — ek minute mein aqi poochh lena, turant number mil jayega.`
        : `Hello! AERO here. The live data feed is catching its breath this second — ask "aqi" in a minute and you will get exact numbers.`
    case 'aqi_now':
    case 'explain_air':
      return `${dataLine} Jab tak wo aata hai: ${hi ? 'subah aur late night mein windows band rakho, heavy outdoor exertion sirf cleanest window mein karo' : 'keep windows shut in early-morning and late-night smog hours, and push heavy outdoor exertion into the cleanest window shown on the dashboard'}.`
    case 'mask':
      return `${dataLine} ${hi ? 'Rule of thumb: hawa dikhe ya smell aaye to N95/FFP2 pehno — surgical mask PM2.5 nahi rokta.' : 'Rule of thumb: if the air looks hazy or smells of smoke, wear an N95/FFP2 — surgical masks do not stop PM2.5.'}`
    case 'outdoor_activity':
      return `${dataLine} ${hi ? 'General rule: AQI 100 se neeche bahar theek, 200 ke upar exertion andar — dashboard par exact level check kar lo.' : 'General rule: outdoors is fine under AQI 100, keep exertion indoors above 200 — the dashboard shows the exact live level.'}`
    case 'family_kids':
    case 'asthma_condition':
      return `${dataLine} ${hi ? 'Sensitive members (bacche, buzurg, asthma) ke liye 101-200 par bhi outdoor time kaato, 200+ par andar rakho.' : 'Sensitive members (kids, seniors, asthma) should cut outdoor time from AQI 101-200 and stay indoors above 200.'}`
    case 'forecast_trend':
      return `${dataLine} ${hi ? 'Pattern usually: raat ko peak, dopahar mein cleanest — dashboard ka hourly chart par exact numbers hain.' : 'Typical pattern: peaks overnight, cleanest mid-afternoon — the dashboard hourly chart has the exact numbers.'}`
    case 'health_effects':
    case 'indoor_purifier':
    case 'ventilation_window':
    case 'travel_commute':
    case 'school_day':
    case 'pregnancy':
    case 'weather_impact':
    case 'tips_general':
      return `${dataLine} ${hi ? 'Tab tak: AQI 200+ par N95 + windows band + HEPA purifier — dashboard par live level dikhta hai.' : 'Meanwhile the safe default: above AQI 200 use an N95, keep windows shut and run a HEPA purifier — the dashboard shows the live level.'}`
    default:
      return null // definition/plants/thanks/capabilities/off_topic degrade fine below
  }
}
