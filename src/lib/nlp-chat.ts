/**
 * AERO Lite — the built-in NLP fallback copilot.
 *
 * When no AI provider is configured, the provider quota is cooling down, or
 * Google's endpoint is unreachable from the host region, the chat still needs
 * to answer. This module is a dependency-free natural-language engine:
 *
 *  - language detection  (English / Hinglish / Devanagari)
 *  - intent classification (weighted keyword scoring, 20+ intents)
 *  - context grounding   (every answer quotes the live AQI block)
 *  - multi-turn inheritance (short follow-ups inherit the previous intent)
 *
 * Deterministic by design: the same question + context yields the same reply,
 * which keeps replies cacheable; phrasing rotates across different questions.
 */

export interface NlpMember {
  name?: string
  ageGroup?: string
  conditions?: string
  outdoorHours?: number
  location?: string
}

export interface NlpContext {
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
  activities?: string
  members?: NlpMember[]
  /** true when no location could be resolved at all (no place in the message,
   *  no home area on the chat and none on the linked account) — the honest
   *  answer is a "set your home area" prompt, never a fake network error */
  noLocation?: boolean
}

export type NlpLang = 'en' | 'hinglish'

/* ------------------------------------------------------------ language */

const HINGLISH_MARKERS =
  /\b(hai|hain|hoga|hogi|kya|kyu|kyon|kaise|kaisa|kaisi|kitna|kitne|mera|meri|mere|apna|bachche|bacche|baccha|bhai|yaar|acha|achha|accha|thik|theek|nahi|haan|matlab|chahiye|chahiye|sakta|sakte|sakti|karo|karna|kar|abhi|ghar|bahar|baahar|andar|batao|bata|dedo|dena|jaldi|raat|subah|shaam|din|kal|aaj|hawa|saans|dama|damma|sehat|tabiyat|bimari|khatra|paudha|pata|zara|wala|wali|hum|tum|aap|bhi|par|liye|liye|gya|jata|raha|rahi)\b/i

export function detectLanguage(text: string): NlpLang {
  if (!text) return 'en'
  if (/[\u0900-\u097F]/.test(text)) return 'hinglish'
  return HINGLISH_MARKERS.test(text) ? 'hinglish' : 'en'
}

/* ------------------------------------------------------------ intents */

export type NlpIntent =
  | 'greeting'
  | 'aqi_now'
  | 'explain_air'
  | 'definition'
  | 'health_effects'
  | 'mask'
  | 'outdoor_activity'
  | 'family_kids'
  | 'asthma_condition'
  | 'indoor_purifier'
  | 'ventilation_window'
  | 'travel_commute'
  | 'compare_cities'
  | 'forecast_trend'
  | 'plants'
  | 'tips_general'
  | 'thanks'
  | 'capabilities'
  | 'off_topic'

const INTENT_KEYWORDS: Record<NlpIntent, Array<[RegExp, number]>> = {
  greeting: [[/^(hi|hello|hey|namaste|namaskar|good\s*(morning|afternoon|evening|day))\b/i, 6], [/kaise\s*ho|how\s*are\s*you/i, 4]],
  aqi_now: [
    [/\b(aqi|air\s*quality|pollution\s*level|pollution\s*index)\b/i, 5],
    [/\b(current|right\s*now|abhi|now|today\s*ka|aaj\s*ka)\b/i, 2],
    [/\b(how'?s|how\s*is|whats|what'?s|kitna|kitne|kaisa|kaisi|status|update|check|bata|batao|report)\b/i, 2],
    [/\b(hawa|air|smog|here|yaha|yahan|idhar|pollution)\b/i, 2],
  ],
  explain_air: [[/explain.*(like.*five|simple)|eli5|samjhao/i, 7], [/\b(what.*happening|kya.*hal|smog|situation)\b/i, 3]],
  definition: [[/\bwhat\s*(is|are)\s*(aqi|pm2\.?5|pm10|the\s*index)\b/i, 7], [/\b(meaning|means|matlab|define|definition|kya\s*hota)\b/i, 4], [/\b(pm2\.?5|pm10|particulate)\b/i, 3]],
  health_effects: [[/\b(health|healthy|harm|unsafe|dangerous|danger|safe|risk|affect|effect|asar|khatra|sehat|tabiyat)\b/i, 4], [/\b(breath|breathing|lungs|heart|cough|throat|eyes|burning|saans|jalan)\b/i, 4], [/\b(ill|sick|bimari|bimar)\b/i, 4]],
  mask: [[/\b(mask|masks|n95|n99|ffp2|ffp3|surgical\s*mask|face\s*cover|ppe)\b/i, 8], [/\b(mask|maaska|maska)\b/i, 6], [/[\u092E\u093E][\u0938\u094D]?[\u0915]/, 5]],
  outdoor_activity: [[/\b(outdoor|outside|walk|walking|jog|jogging|run|running|cycl|gym|exercise|workout|play|playing|sports|park|picnic)\b/i, 5], [/\b(go\s*out|going\s*out|step\s*out|can\s*i\s*go|should\s*i\s*go)\b/i, 5], [/\b(bahar|baahar|ghumne|khel|jogging|sair)\b/i, 5], [/\b(evening\s*walk|morning\s*walk)\b/i, 6]],
  family_kids: [[/\b(kids?|child|children|baby|infant|toddler|school)\b/i, 6], [/\b(elderly|parents?|grand\s*(ma|pa|mother|father)|mom|dad|mummy|papa|dadi|dada|nani|nana)\b/i, 6], [/\b(daughter|son|wife|husband|family|household|members?)\b/i, 4], [/\b(bacch|bachch|beta|beti|ghar\s*wale|pariwar|parivaar)\b/i, 6], [/\b(play\s*outside|kids\s*play)\b/i, 6]],
  asthma_condition: [[/\b(asthma|asthama|copd|bronchitis|emphysema|lung\s*(disease|problem|patient)|wheeze|inhaler|nebulis)\b/i, 9], [/\b(dama|damma|saans\s*(phoolna|ki)|allerg|allergy)\b/i, 7]],
  indoor_purifier: [[/\b(indoor|indoors|inside|home|house|room|apartment)\b/i, 4], [/\b(purifier|hepa|filter|honeywell|philips|air\s*conditioner|ac\b|coolers?)\b/i, 6], [/\b(clean\s*room|cleanroom|safe\s*room)\b/i, 7], [/\b(ghar|andar|kamre|kamra)\b/i, 4]],
  ventilation_window: [[/\b(window|windows|ventilat|cross\s*ventilat|khidki|open\s*the)\b/i, 6], [/\b(best\s*(time|window|hour)|cleanest\s*(window|time|hour)|when\s*to\s*open|kab\s*khol)\b/i, 6]],
  travel_commute: [[/\b(travel|commute|driving|drive|metro|bus|train|cab|uber|ola|bike|motorcycle|scooter|flight|airport|station)\b/i, 6], [/\b(safar|yatra|scooter|gaadi)\b/i, 5]],
  compare_cities: [[/\b(compare|comparison|versus|vs\.?\b|better\s*city|cleanest\s*city|dirtiest|worst\s*city|rank|ranking|network)\b/i, 6], [/\b(delhi|mumbai|kolkata|chennai|bangalore|bengaluru|hyderabad|pune|noida|gurgaon|gurugram|ghaziabad|kanpur|lucknow|jaipur|patna|ahmedabad)\b.*\b(aqi|vs|compare|better|worse|clean|dirty)\b/i, 5]],
  forecast_trend: [[/\b(forecast|tomorrow|kal\b|next\s*(24|hours|few)|later\s*today|tonight|evening|morning|night|this\s*week|trend|improve|worsen|better\s*or\s*worse|will\s*it)\b/i, 4], [/\b(aaj\s*raat|kal\s*subah|kaisa\s*hoga|barhega|ghatega)\b/i, 5]],
  plants: [[/\b(plants?|trees?|aloevera|aloe\s*vera|snake\s*plant|money\s*plant|tulsi|paudhe|paudha|garden\s*inside)\b/i, 7]],
  tips_general: [[/\b(tips?|advice|suggest|recommend|what\s*should\s*i|kya\s*kar|kaise\s*bach|solution|protect|precaut|safety)\b/i, 5], [/\b(help\s*me|batao\s*kya|upay|bachav|suraksha)\b/i, 5]],
  thanks: [[/\b(thanks?|thank\s*you|thx|shukriya|dhanyavad|dhanyawad|great|awesome|nice|good\s*job|perfect|helpful)\b/i, 6]],
  capabilities: [[/\b(who\s*are\s*you|what\s*can\s*you|your\s*name|aero\s*hai|about\s*you|features|what\s*do\s*you\s*do|help\s*me\s*with|kya\s*kar\s*sakte)\b/i, 7]],
  off_topic: [[/\b(cricket|match|movie|film|politics|election|stock|crypto|joke|recipe|song|dance|homework|love|date)\b/i, 4]],
}

/** Pick the best intent for a message (with 1-turn inheritance for follow-ups). */
export function classifyIntent(text: string, prevUserText?: string): NlpIntent {
  const scores = new Map<NlpIntent, number>()
  const add = (t: string, w: Map<NlpIntent, number>) => {
    for (const [intent, rules] of Object.entries(INTENT_KEYWORDS) as Array<[NlpIntent, Array<[RegExp, number]>]>) {
      let s = 0
      for (const [re, weight] of rules) if (re.test(t)) s += weight
      if (s > 0) w.set(intent, (w.get(intent) ?? 0) + s)
    }
  }

  add(text, scores)
  // explicit family member as the subject of an activity → family question
  // ("can my kids play outside", "evening walk safe for my parents", "bacche bahar khel sakte hain")
  if (
    /\b(kids?|child|children|bacch\w*|beta|beti|parents?|mummy|papa|dadi|dada|nani|nana|grand\w*|buzurg|ghar\s*wale|pariwar|parivaar|family)\b/i.test(text) &&
    /\b(play|playing|outside|outdoor|walk|walking|safe|safety|khel|bahar|baahar|exercise|go\s*out|going\s*out|jaana|ghumne)\b/i.test(text)
  ) {
    scores.set('family_kids', (scores.get('family_kids') ?? 0) + 6)
  }
  const best = [...scores.entries()].sort((a, b) => b[1] - a[1])[0]

  // short pronoun follow-ups ("what about him?", "and my daughter?") inherit
  const followUp = /\b(it|them|him|her|they|us|too|also|and|bhi)\b/i.test(text) || text.trim().split(/\s+/).length <= 4
  if ((!best || followUp) && prevUserText) {
    const prevScores = new Map<NlpIntent, number>()
    add(prevUserText, prevScores)
    const prevBest = [...prevScores.entries()].sort((a, b) => b[1] - a[1])[0]
    if (prevBest && (!best || prevBest[1] >= best[1] * 1.2)) return prevBest[0]
  }

  return best?.[0] ?? 'tips_general'
}

/* ------------------------------------------------------------ context helpers */

function catOf(ctx: NlpContext): { aqi: number; cat: string; severe: boolean; poor: boolean; moderate: boolean; ok: boolean } {
  const aqi = ctx.aqi ?? 0
  const cat = (ctx.category ?? '').toLowerCase()
  return {
    aqi,
    cat: ctx.category ?? 'unknown',
    severe: aqi >= 301 || cat.includes('severe'),
    poor: aqi >= 201 || cat.includes('poor') || cat.includes('very poor'),
    moderate: aqi >= 101 || cat.includes('moderate'),
    ok: aqi > 0 && aqi <= 100,
  }
}

function place(ctx: NlpContext): string {
  return ctx.location || 'your area'
}

function worstFor(ctx: NlpContext): string {
  const c = catOf(ctx)
  const sensitive = (ctx.members ?? []).filter((m) =>
    /child|kid|infant|toddler|senior|elder/i.test(m.ageGroup ?? '') || /asthma|copd|heart|lung|diabet/i.test(m.conditions ?? ''),
  )
  if (sensitive.length) {
    const names = sensitive.map((m) => m.name).filter(Boolean).slice(0, 3).join(', ')
    return names ? `${names} feel it first` : 'sensitive members feel it first'
  }
  if (c.severe || c.poor) return 'everyone feels it, sensitive groups worst'
  if (c.moderate) return 'sensitive groups (kids, seniors, asthma) feel it first'
  return 'most people are fine'
}

function trendLine(ctx: NlpContext): string {
  if (!ctx.trend) return ''
  const t = ctx.trend.toLowerCase()
  if (t.includes('worsen')) return 'Air is trending worse over the next few hours, so front-load outdoor work early.'
  if (t.includes('improv')) return 'Air should improve in the coming hours — better news later in the day.'
  return 'Levels should hold roughly steady for the next few hours.'
}

/**
 * True when the live snapshot never arrived (upstream hiccup, cache cold) —
 * every number-quoting reply must degrade honestly instead of printing
 * "AQI 0 — unknown", which reads like a sensor reading of zero.
 */
function noData(ctx: NlpContext): boolean {
  return ctx.aqi == null || !Number.isFinite(ctx.aqi) || (ctx.aqi === 0 && !ctx.category)
}

function windowLine(ctx: NlpContext): string {
  return ctx.bestWindow ? `Cleanest window ahead: ${ctx.bestWindow}.` : 'Check the dashboard for the cleanest 3-hour window before planning.'
}

/** Deterministic small variation so different questions don't always read identically. */
function pick<T>(variants: T[][], seed: string): T {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0
  const set = variants[Math.abs(h) % variants.length]
  return set[Math.abs(h >> 7) % set.length]
}

function maskRec(ctx: NlpContext, hi: boolean): string {
  const c = catOf(ctx)
  if (c.severe) return hi ? 'Bahar nikalna ho to N95/FFP2 mask zaroor pehno — surgical mask kaafi nahi hai is level par.' : 'N95/FFP2 is mandatory outdoors at this level — surgical or cloth masks do not seal well enough.'
  if (c.poor) return hi ? 'N95/FFP2 mask pehno bahar, especially bacche aur buzurg log.' : 'Wear an N95/FFP2 outdoors; surgical masks only cut coarse dust, not PM2.5.'
  if (c.moderate) return hi ? 'Traffic ke paas surgical mask kaafi hai, heavy exertion avoid karo.' : 'A surgical mask helps near traffic; skip heavy outdoor exertion.'
  return hi ? 'Is level par mask ki zaroorat nahi.' : 'No mask needed at this level.'
}

/* ------------------------------------------------- degraded (no live data) */

/**
 * Honest, still-useful answers for when the live snapshot never arrived.
 * Never quotes a number ("AQI 0" is a bug, not a reading) — explains the
 * hiccup in one line and gives the level-agnostic advice for the intent.
 */
function degradedReply(intent: NlpIntent, ctx: NlpContext, hi: boolean): string | null {
  // no home area known — say exactly that, never pretend the network blinked
  // ("I can't reach the live reading" for a location we were never told was WRONG)
  if (ctx.noLocation && intent !== 'greeting' && intent !== 'capabilities' && intent !== 'thanks') {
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
    case 'tips_general':
      return `${dataLine} ${hi ? 'Tab tak: AQI 200+ par N95 + windows band + HEPA purifier — dashboard par live level dikhta hai.' : 'Meanwhile the safe default: above AQI 200 use an N95, keep windows shut and run a HEPA purifier — the dashboard shows the live level.'}`
    default:
      return null // definition/plants/thanks/capabilities/off_topic degrade fine below
  }
}

/* ------------------------------------------------------------ replies */

function replyFor(intent: NlpIntent, ctx: NlpContext, lang: NlpLang, seed: string): string {
  const c = catOf(ctx)
  const hi = lang === 'hinglish'
  const members = ctx.members ?? []
  const hasKids = members.some((m) => /child|kid|infant|toddler/i.test(m.ageGroup ?? ''))
  const hasSenior = members.some((m) => /senior|elder/i.test(m.ageGroup ?? ''))
  const hasAsthma = members.some((m) => /asthma|copd|lung/i.test(m.conditions ?? ''))
  const who = worstFor(ctx)
  const loc = place(ctx)

  // live snapshot missing → honest degraded answers, never "AQI 0"
  if (noData(ctx)) {
    const degraded = degradedReply(intent, ctx, hi)
    if (degraded) return degraded
  }

  switch (intent) {
    case 'greeting':
      return pick(
        [
          [
            hi
              ? `Namaste! Main AERO hoon — ${loc} ka AQI abhi ${c.aqi} (${c.cat}) hai. Masks, timing ya family guidance — jo poochhna hai poochho.`
              : `Hello! AERO here — ${loc} is at AQI ${c.aqi} (${c.cat}) right now. Ask me about masks, timing, or your family's risk.`,
            hi
              ? `Hi! AERO reporting — ${loc} ki air abhi AQI ${c.aqi} par hai, category "${c.cat}". Batao, kya jaanna hai?`
              : `Hi! AERO on station — air at ${loc} reads AQI ${c.aqi}, "${c.cat}". What would you like to know?`,
          ],
        ],
        seed,
      )

    case 'aqi_now':
    case 'explain_air':
      return [
        hi
          ? `${loc} ka current AQI ${c.aqi} hai — category "${c.cat}"${ctx.dominant ? `, dominant pollutant ${ctx.dominant}` : ''}.`
          : `${loc} is at AQI ${c.aqi} — "${c.cat}"${ctx.dominant ? `, with ${ctx.dominant} as the dominant pollutant` : ''}. ${who.charAt(0).toUpperCase()}${who.slice(1)}.`,
        trendLine(ctx) || windowLine(ctx),
        hi
          ? c.severe
            ? 'Abhi sabse safe plan: ghar ke andar raho, purifier chalao, aur bahar ka kaam kal cleanest window par daalo.'
            : c.poor
              ? 'Outdoor time ghatao aur N95 pehno — details dashboard par hain.'
              : c.moderate
                ? 'Heavy outdoor exercise avoid karo, baaki routine theek chal sakta hai.'
                : 'Is level par normal routine theek hai — enjoy the day.'
          : c.severe
            ? 'Safest plan: stay indoors, run the purifier, and push outdoor errands to the cleanest window.'
            : c.poor
              ? 'Cut outdoor time and mask up — the dashboard tracks the best window.'
              : c.moderate
                ? 'Keep intense workouts indoors; light activity outside is fine.'
                : 'Normal routines are fine at this level — enjoy it.',
      ]
        .filter(Boolean)
        .join(' ')

    case 'definition':
      return hi
        ? 'AQI yaani Air Quality Index — 0 se 500 ka scale jo air ko 6 categories mein batata hai: Good (0-50), Satisfactory (51-100), Moderate (101-200), Poor (201-300), Very Poor (301-400), Severe (400+). PM2.5 wo microscopic particles hain (2.5 micron se patle) jo lungs ke andar chale jaate hain — yahi usually AQI ko drive karte hain. Tumhara area abhi AQI ' +
            `${c.aqi} (${c.cat}) par hai.`
        : 'AQI is the Air Quality Index — a 0-500 scale split into 6 bands: Good (0-50), Satisfactory (51-100), Moderate (101-200), Poor (201-300), Very Poor (301-400), Severe (400+). PM2.5 means particles thinner than 2.5 microns that reach deep into the lungs — usually what drives the index. Your area reads AQI ' +
            `${c.aqi} (${c.cat}) right now.`

    case 'health_effects':
      return [
        hi
          ? `AQI ${c.aqi} (${c.cat}) par ${who}.`
          : `At AQI ${c.aqi} (${c.cat}), ${who}.`,
        c.severe || c.poor
          ? hi
            ? 'Lambi exposure se cough, throat jalan, saans phoolna aur asthma flare ho sakta hai — heart patients ko bhi dhyan rakhna chahiye.'
            : 'Long exposure can trigger coughing, throat irritation, breathlessness and asthma flares; heart patients should be extra careful.'
          : hi
            ? 'Is level par minor irritation ho sakti hai sensitive logon ko, baaki sab theek.'
            : 'At this level sensitive people may notice mild irritation; most are unaffected.',
        ctx.whoNote ? `Reference: ${ctx.whoNote}.` : '',
        hi ? 'Symptoms dikhe to outdoor time kaato aur doctor se baat karo.' : 'If symptoms show up, cut outdoor time and check with a doctor.',
      ]
        .filter(Boolean)
        .join(' ')

    case 'mask':
      return [
        maskRec(ctx, hi),
        hi
          ? 'Fit matter karta hai: nose bridge par seal, beard seal kharab karta hai, aur mask jab tak damp na ho jaye tab tak chalega.'
          : 'Fit matters: press the nose clip for a seal, and remember a beard breaks the seal; replace the mask once it gets damp.',
        windowLine(ctx),
      ].join(' ')

    case 'outdoor_activity': {
      const verdict = c.severe
        ? hi ? 'Aaj outdoor workout cancel — andar indoor alternative karo.' : 'Cancel outdoor workouts today — move them indoors.'
        : c.poor
          ? hi ? 'Outdoor sirf zaroori kaam ke liye, exercise andar.' : 'Keep outdoor time to essentials; exercise indoors.'
          : c.moderate
            ? hi ? 'Light walk theek hai, par jogging/cycling jaisi heavy cheez cleanest window mein karo.' : 'A light walk is fine, but shift jogging or cycling into the cleanest window.'
            : hi ? 'Aaj bahar exercise ke liye accha din hai.' : 'Good day for outdoor exercise.'
      return [verdict, windowLine(ctx), trendLine(ctx)].filter(Boolean).join(' ')
    }

    case 'family_kids': {
      if (!members.length) {
        return hi
          ? 'Family profiles abhi set nahi hain — Health tab mein members add karo (sign-in ke baad), phir main har member ke liye alag guidance de sakta hoon: bacchon, buzurg aur patients ke liye alag rules.'
          : 'No family profiles yet — sign in and add members in the Health tab, and I will give per-person guidance: separate rules for kids, seniors and patients.'
      }
      const bits: string[] = []
      if (hasKids) bits.push(hi ? 'Bacchon ko aaj heavy khel se rok do aur school-time mask check karo' : 'Hold the kids back from heavy outdoor play and check their school mask')
      if (hasSenior) bits.push(hi ? 'buzurg members ki morning walk late morning mein shift karo' : 'shift the seniors\u2019 walk to late morning')
      if (hasAsthma) bits.push(hi ? 'asthma wale member ka inhaler pass mein rakho' : 'keep the asthma member\u2019s inhaler within reach')
      const named = members.slice(0, 4).map((m) => m.name).filter(Boolean).join(', ')
      return [
        `${loc} par AQI ${c.aqi} (${c.cat}) — ${who}.`,
        bits.length ? `${bits.join('; ')}.` : hi ? 'Routine members ke liye normal rahega, bas outdoor time monitor karo.' : 'Routines can stay normal for most members; just monitor outdoor time.',
        named && hi ? `Maine ${named} ko dhyan mein rakha hai — Health tab mein poora risk radar hai.` : '',
        windowLine(ctx),
      ]
        .filter(Boolean)
        .join(' ')
    }

    case 'asthma_condition':
      return [
        c.severe || c.poor
          ? hi
            ? 'AQI ' + c.aqi + ' asthma ke liye risky hai: reliever inhaler saath mein rakho, purifier wale kamre mein so jao, aur bahar exertion band.'
            : `AQI ${c.aqi} is risky for asthma: keep the reliever inhaler handy, sleep in the purifier room, and stop outdoor exertion.`
          : hi
            ? 'AQI ' + c.aqi + ' par asthma manage ho sakta hai — bas heavy outdoor exertion cleanest window mein karo.'
            : `AQI ${c.aqi} is manageable for asthma — just keep heavy exertion inside the cleanest window.`,
        hi
          ? 'Wheeze, chest tightness ya inhaler ki bar baar zaroorat dikhe to doctor ko dikhao.'
          : 'If wheeze, chest tightness or frequent inhaler need shows up, see a doctor.',
        windowLine(ctx),
      ]
        .filter(Boolean)
        .join(' ')

    case 'indoor_purifier': {
      const leak = c.severe || c.poor
      return [
        hi
          ? `Clean room setup: ek kamre chuno, windows + doors band rakho, HEPA purifier full speed par chalao (pehle 30-60 min), aur us kamre mein time bitao.`
          : 'Clean-room setup: pick one room, keep windows and doors shut, run the HEPA purifier at full speed for the first 30-60 minutes, then spend time there.',
        leak
          ? hi
            ? 'AQI ' + c.aqi + ' par leakage jaldi hoti hai — door gaps ke pass wet towel rakhna aur AC fan recirculate par rakhna madad karta hai.'
            : `At AQI ${c.aqi} leakage builds fast — a damp towel at door gaps and the AC on recirculate help.`
          : hi
            ? 'Is level par simple ventilation kaafi hai, purifier optional.'
            : 'At this level simple ventilation is enough; a purifier is optional.',
        ctx.dispersion ? `Note: ${ctx.dispersion}` : '',
      ]
        .filter(Boolean)
        .join(' ')
    }

    case 'ventilation_window':
      return [
        windowLine(ctx),
        c.severe || c.poor
          ? hi
            ? 'Is level par windows abhi band rakho — sirf cleanest window mein 10-15 min cross-ventilation karo.'
            : 'Keep windows shut now — ventilate only in 10-15 minute bursts during the cleanest window.'
          : hi
            ? 'Is level par subah ya raat ko halka ventilation theek hai.'
            : 'Light ventilation in early morning or night is fine at this level.',
        ctx.dispersion ? `Atmosphere: ${ctx.dispersion}` : '',
      ]
        .filter(Boolean)
        .join(' ')

    case 'travel_commute':
      return [
        c.severe
          ? hi ? 'Commute ke waqt car cabin recirculation on rakho aur N95 pehno — public transport mein bhi.' : 'Keep the car on recirculate and wear an N95 even on public transport.'
          : c.poor
            ? hi ? 'Travel theek hai par mask pehno, especially bike/scooter par — two-wheeler par exposure sabse zyada hoti hai.' : 'Travel is fine with a mask — exposure is highest on two-wheelers.'
            : hi ? 'Aaj travel ke liye koi khaas issue nahi.' : 'No special travel precautions today.',
        ctx.activities ? `Activity verdicts: ${ctx.activities}.` : '',
        windowLine(ctx),
      ]
        .filter(Boolean)
        .join(' ')

    case 'compare_cities':
      return [
        hi
          ? `Comparison page par ${'67'} cities ka live CPCB ranking hai — wahan dekho kaun sa city abhi cleanest/dirtiest hai.`
          : 'The Compare page ranks 67 cities live on the CPCB scale — check which city is cleanest or dirtiest right now.',
        hi
          ? `Tumhara area (${loc}) AQI ${c.aqi} par hai. Rank aur delta column se pata chalega kaun sa sheher tumse better chal raha hai.`
          : `Your area (${loc}) reads AQI ${c.aqi}; the delta column shows which cities are breathing cleaner or dirtier air than you.`,
        ctx.whoNote ? `Reference: ${ctx.whoNote}.` : '',
      ]
        .filter(Boolean)
        .join(' ')

    case 'forecast_trend':
      return [
        trendLine(ctx) ||
          (hi
            ? `Aaj ka pattern: ${ctx.weather ?? 'weather data dashboard par hai'}.`
            : `Today's pattern: ${ctx.weather ?? 'see the dashboard for weather'}.`),
        windowLine(ctx),
        hi ? 'Raat ko usually peak hota hai — shaam ke plans se pehle dashboard re-check karo.' : 'Evening peaks are typical — recheck the dashboard before evening plans.',
      ]
        .filter(Boolean)
        .join(' ')

    case 'plants':
      return hi
        ? 'Indoor plants (snake plant, money plant, aloe vera) lagbhag zero filtration dete hain — ek purifier ke saamne khaas kuch nahi. Ye mood ke liye acche hain, air ke liye nahi. Asli jawab HEPA purifier + sealed room hai.'
        : 'Indoor plants (snake plant, money plant, aloe vera) filter almost nothing — they are good for mood, not for PM2.5. The real fix is a HEPA purifier plus a sealed room.'

    case 'tips_general':
      return [
        hi
          ? `AQI ${c.aqi} (${c.cat}) ke liye top 3:`
          : `Top 3 moves for AQI ${c.aqi} (${c.cat}):`,
        c.severe || c.poor
          ? hi
            ? '- N95 bahar, windows band peak hours mein, HEPA purifier on'
            : '- N95 outdoors, windows shut in peak hours, HEPA purifier on'
          : c.moderate
            ? hi
              ? '- heavy exertion andar, ventilation cleanest window mein, traffic ke waqt mask'
              : '- heavy exertion indoors, ventilate in the cleanest window, mask near traffic'
            : hi
              ? '- koi khaas precaution nahi, din enjoy karo'
              : '- no special precautions — enjoy the day',
        windowLine(ctx),
      ]
        .filter(Boolean)
        .join('\n')

    case 'thanks':
      return pick(
        [
          [
            hi ? 'Anytime! Dashboard par AQI refresh hota rehta hai — jab bhi poochhna ho, main yahin hoon.' : 'Anytime! The dashboard refreshes live — ping me whenever you need the air picture.',
            hi ? 'Khush raho — aur yaad rakho, cleanest window dashboard par updated rehti hai.' : 'Stay safe — and remember the cleanest window is always on the dashboard.',
          ],
        ],
        seed,
      )

    case 'capabilities':
      return hi
        ? 'Main AERO hoon — AeroGuard ka air copilot. Main AQI status, mask guidance, family-specific advice (bacche, buzurg, asthma), clean-room setup, ventilation timing, forecast patterns aur city comparison samjhata hoon. Hindi, Hinglish ya English — jo comfortable ho.'
        : 'I am AERO, the AeroGuard air copilot. I can read the live AQI, guide masks and timing, give family-specific advice (kids, seniors, asthma), plan a clean room, explain trends, and compare cities. Hindi, Hinglish or English — your pick.'

    case 'off_topic':
    default:
      return hi
        ? 'Wo mere zone se bahar hai — main air quality, health guidance, masks, timing aur family safety par expert hoon. Air ke baare mein kuch poochho, turant grounded jawab milega.'
        : 'That one is outside my lane — I specialize in air quality, health guidance, masks, timing and family safety. Ask me anything air-related and you will get a grounded answer.'
  }
}

/* ------------------------------------------------------------ public API */

export interface NlpTurn {
  role: string
  content: string
}

/**
 * Build the fallback reply for a chat turn.
 * `history` = recent conversation (oldest → newest, last item is the new user message).
 */
export function nlpReply(history: NlpTurn[], ctx: NlpContext): string {
  const turns = history.filter((m) => m && typeof m.content === 'string' && m.content.trim())
  const last = turns[turns.length - 1]
  if (!last || last.role !== 'user') return ''

  const prevUser = [...turns].reverse().slice(1).find((m) => m.role === 'user')
  const lang = detectLanguage(last.content)
  const intent = classifyIntent(last.content, prevUser?.content)
  return replyFor(intent, ctx, lang, last.content.trim().toLowerCase())
}

/* test hooks */
export const __internals = { catOf, worstFor, trendLine, windowLine, maskRec, pick }
