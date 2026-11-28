/**
 * AERO Lite — the built-in NLP copilot (v2).
 *
 * When the AI agent is switched off, the provider quota is cooling down, or
 * Google's endpoint is unreachable from the host region, the chat still needs
 * to answer — instantly, on zero quota. This module is a dependency-free
 * natural-language engine:
 *
 *  - language detection   (English / Hinglish / Devanagari, wide marker list)
 *  - intent classification (weighted keyword scoring, 30+ intents)
 *  - context grounding    (every answer quotes the live AQI block)
 *  - multi-turn inheritance (short follow-ups inherit the previous intent)
 *  - deterministic TOOL BRIDGE (nlpToolPlan): free text → the SAME agent tools
 *    the Gemini loop uses (threshold, alerts, home, brain mode, tools switch,
 *    memory reset) — so "agentic features" survive with zero AI quota, on the
 *    web and in Telegram alike. Confirmation text comes from nlpToolConfirm.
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
  /** the subject's alert settings — grounds alerts_status answers */
  alerts?: { enabled: boolean; threshold: number; home?: string | null }
  /** the control-plane brain mode ('auto' | 'gemini' | 'nlp') */
  brainMode?: string
  /** whether the agent's tools are enabled for this subject */
  toolsEnabled?: boolean
  /** which surface is asking — shapes capability/settings answers */
  surface?: 'web' | 'telegram'
  /** true when no location could be resolved at all (no place in the message,
   *  no home area on the chat and none on the linked account) — the honest
   *  answer is a "set your home area" prompt, never a fake network error */
  noLocation?: boolean
}

export type NlpLang = 'en' | 'hinglish'

/* ------------------------------------------------------------ language */

const HINGLISH_MARKERS =
  /\b(hai|hain|hoga|hogi|honge|kya|kyu|kyon|kaise|kaisa|kaisi|kitna|kitne|kitni|mera|meri|mere|apna|apni|bachche|bacche|baccha|bhai|yaar|acha|achha|accha|thik|theek|nahi|haan|haanji|matlab|chahiye|sakta|sakte|sakti|karo|karna|kar|karta|karti|karenge|abhi|ghar|gharwale|bahar|baahar|andar|batao|bata|batao|dedo|dena|dijiye|jaldi|raat|subah|shaam|din|kal|aaj|aajkal|hawa|saans|dama|damma|sehat|tabiyat|bimari|bimar|khatra|paudha|paudhe|pata|zara|wala|wali|hum|tum|aap|bhi|par|liye|gya|jata|raha|rahi|rahe|shehar|shahar|city|upar|neeche|band|chalu|shuru|khatam|bar|barsat|garmi|sardi|kaun|konsa|kab|kahan|idhar|udhar|yahan|wahan|bahut|thoda|zyada|kam|accha|bura|kharab)\b/i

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
  // ---- v2 intents (agent control plane + breadth) ----
  | 'alerts_status'
  | 'alerts_change'
  | 'settings_help'
  | 'engine_mode'
  | 'who_guideline'
  | 'aqi_scale'
  | 'pollutants_info'
  | 'weather_impact'
  | 'sources_general'
  | 'school_day'
  | 'pregnancy'
  | 'bye'

/**
 * Intents whose answers are DATA or KNOWLEDGE compositions (v4.4): the
 * deterministic engine still builds the verified text, but on the SLM-first
 * brain the on-device model composes the final reply from it. Pure + exported
 * for tests. Tool confirmations and pure chat mechanics stay instant and are
 * NEVER model-rewritten (alerts/settings/mode writes, greetings).
 */
const INSTANT_INTENTS: ReadonlySet<NlpIntent> = new Set<NlpIntent>([
  'greeting',
  'thanks',
  'bye',
  'capabilities',
  'alerts_status',
  'alerts_change',
  'settings_help',
  'engine_mode',
])

export function isRewritableIntent(intent: NlpIntent | null | undefined): boolean {
  return intent != null && intent !== 'off_topic' && !INSTANT_INTENTS.has(intent)
}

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
  compare_cities: [[/\b(compare|comparison|versus|vs\.?\b|better\s*city|cleanest\s*city|dirtiest|worst\s*city|rank|ranking|network)\b/i, 8], [/\b(delhi|mumbai|kolkata|chennai|bangalore|bengaluru|hyderabad|pune|noida|gurgaon|gurugram|ghaziabad|kanpur|lucknow|jaipur|patna|ahmedabad)\b.*\b(aqi|vs|compare|better|worse|clean|dirty)\b/i, 5]],
  forecast_trend: [[/\b(forecast|tomorrow|kal\b|next\s*(24|hours|few)|later\s*today|tonight|evening|morning|night|this\s*week|trend|improve|worsen|better\s*or\s*worse|will\s*it)\b/i, 4], [/\b(aaj\s*raat|kal\s*subah|kaisa\s*hoga|barhega|ghatega)\b/i, 5]],
  plants: [[/\b(plants?|trees?|aloevera|aloe\s*vera|snake\s*plant|money\s*plant|tulsi|paudhe|paudha|garden\s*inside)\b/i, 7]],
  tips_general: [[/\b(tips?|advice|suggest|recommend|what\s*should\s*i|kya\s*kar|kaise\s*bach|solution|protect|precaut|safety)\b/i, 5], [/\b(help\s*me|batao\s*kya|upay|bachav|suraksha)\b/i, 5]],
  thanks: [[/\b(thanks?|thank\s*you|thx|shukriya|dhanyavad|dhanyawad|great|awesome|nice|good\s*job|perfect|helpful)\b/i, 6]],
  capabilities: [[/\b(who\s*are\s*you|what\s*can\s*you|your\s*name|aero\s*hai|about\s*you|features|what\s*do\s*you\s*do|help\s*me\s*with|kya\s*kar\s*sakte)\b/i, 7]],
  off_topic: [[/\b(cricket|match|movie|film|politics|election|stock|crypto|joke|recipe|song|dance|homework|love|date)\b/i, 4]],
  alerts_status: [
    [/\b(alerts?|notifications?)\b[^.?!]{0,30}\b(on\?|off\?|status|enabled|active|working|setting|set\s*hain|lag\w*)\b/i, 8],
    [/\bare\s*(my|the)\s*alerts?\b|\balerts?\s*(on|off)\b[^.?!]{0,12}\?/i, 8],
    [/\b(threshold|limit|seema)\b[^.?!]{0,24}\b(kya|what|kitna|current|my)\b/i, 6],
    [/\b(kya|what|kitna|current|my)\b[^.?!]{0,24}\b(threshold|limit|seema)\b/i, 6],
    [/\bwhat\s*(is|'s)\s*my\s*(threshold|limit|alert\s*setting)\b/i, 8],
    [/\b(what|kya)\b[^.?!]{0,12}\b(my\s*(alert|threshold|limit)|alert\s*settings)\b/i, 6],
  ],
  alerts_change: [
    [/\b(remind|notify|alert)\s*me\b/i, 7],
    [/\b(watch|monitor|track|dhyan|nazar)\b[^.?!]{0,25}\b(aqi|air|pollution|level)\b/i, 5],
    [/\bbata(de|na|o)?\s*jab\s*(aqi|air)\b/i, 6],
  ],
  settings_help: [
    [/\b(commands?|slash\s*commands?)\b/i, 8],
    [/\bhow\s*(do|to|can)\b[^.?!]{0,30}\b(set|change|configure|customis|customiz|setup|turn)\b/i, 6],
    [/\b(settings?|preferences?|configure)\b/i, 5],
    [/\b(setup|setting)\s*kaise/i, 7],
  ],
  engine_mode: [
    [/\b(which|kaun\s*sa)\b[^.?!]{0,18}\b(mode|brain|engine|model)\b/i, 9],
    [/\b(who|kaun)\b[^.?!]{0,14}\b(answering|reply|jawab|de\s*raha)\b/i, 7],
    [/\b(are\s*you\s*(gemini|ai|an?\s*agent|nlp|a\s*bot))\b/i, 8],
    [/\b(gemini|nlp)\s*(mode|engine|brain|answer)?\s*(mein|hain|hai|active)?\s*\?/i, 5],
  ],
  who_guideline: [
    [/\bwho\b[^.?!]{0,20}\b(guideline|limit|standard|safe|recommend)\b/i, 9],
    [/\bsafe\s*(level|limit)\b/i, 7],
    [/\b(\u00b5g\/m\u00b3|ug\/m3|microgram)\b/i, 6],
    [/\b(pm2\.?5)\b[^.?!]{0,25}\b(safe|limit|standard|guideline)\b/i, 8],
  ],
  aqi_scale: [
    [/\b(scale|bands?|categories|colour\s*code|colors?|range)\b[^.?!]{0,25}\b(aqi|air|index)\b/i, 8],
    [/\baqi\b[^.?!]{0,15}\b(scale|bands?|categories|ranges?)\b/i, 8],
    [/\b(what|kya)\s*(is|hai)?\b[^.?!]{0,10}\b(severe|very\s*poor|moderate|satisfactory)\b/i, 6],
    [/\b500\b[^.?!]{0,20}\b(scale|aqi|maximum)\b/i, 5],
  ],
  pollutants_info: [
    [/\b(pm10|no2|so2|ozone|o3|carbon\s*monoxide|co\s*level)\b/i, 8],
    [/\b(pollutant|contaminant|gas|particle)\b[^.?!]{0,25}\b(meaning|means|matlab|what|kya|explain|about)\b/i, 7],
    [/\bexplain\b[^.?!]{0,20}\b(pm2\.?5|pm10|no2|so2|ozone)\b/i, 8],
    [/\bwhich\s*pollutant\b|\bdominant\s*pollutant\b/i, 6],
  ],
  weather_impact: [
    [/\b(rain|rainy|baarish|barish|barsat|monsoon)\b[^.?!]{0,30}\b(help|effect|affect|impact|clean|wash|improve|sudhar)\b/i, 8],
    [/\b(wind|hawa\s*ki\s*raftar|breez)\b[^.?!]{0,25}\b(help|effect|affect|impact|dispers|clean)\b/i, 8],
    [/\b(weather|temperature|humidity|mausam)\b[^.?!]{0,28}\b(effect|affect|impact|role|connection|link)\b/i, 7],
    [/\bwill\s*(rain|wind|weather)\b/i, 7],
    [/\bdoes\s*(rain|cold|heat|winter|temperature)\b/i, 6],
  ],
  sources_general: [
    [/\bwhat\s*(causes|is\s*causing|makes)\b[^.?!]{0,25}\b(pollution|smog|aqi|air\s*(this\s*)?bad|haze)\b/i, 8],
    [/\b(main|common|major|top)\s*(sources?|reasons?|causes?)\b/i, 8],
    [/\b(stubble|parali|crop\s*burning|diwali|cracker|firecrack)\b/i, 7],
    [/\bpollution\b[^.?!]{0,22}\b(kyun|why|kahan\s*se|kaha\s*se|from\s*where|source)\b/i, 7],
  ],
  school_day: [
    [/\b(school|schools|classes?|sports\s*day|assembly|recess|playground)\b/i, 7],
    [/\b(school|classes)\b[^.?!]{0,20}\b(aaj|today|kal|tomorrow|cancel|close|band|khulegi|open)\b/i, 8],
    [/\b(should|can)\b[^.?!]{0,18}\b(school|kids?\s*sports)\b/i, 6],
  ],
  pregnancy: [
    [/\b(pregnant|pregnancy|expecting|garbhavati|garbh\w*|unborn)\b/i, 9],
    [/\b(to-be\s*mom|would-be\s*mother|mom-to-be)\b/i, 8],
  ],
  bye: [[/\b(bye|goodnight|good\s*night|good\s*bye|alvida|shukriya\s*alvida|see\s*you|tata|chalta\s*hoon|nikal\w*\s*hun)\b/i, 7]],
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
  // the previous intent — but a CONFIDENT match in the message itself always
  // stands (score ≥ 8): "compare Delhi and Mumbai" right after a weather
  // question must stay a comparison, not inherit the weather talk.
  const followUp = /\b(it|them|him|her|they|us|too|also|and|bhi)\b/i.test(text) || text.trim().split(/\s+/).length <= 4
  const weakBest = !best || best[1] < 8
  if ((weakBest || (followUp && best[1] < 8)) && prevUserText) {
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
        // the question is still an AIR question ("can my kids play outside
        // today?") — answer it from the CPCB band FIRST, then offer the
        // per-person upgrade; a sign-in wall must never hide the data
        const kidsAdvice = c.severe
          ? hi
            ? 'Bacchon ke liye aaj bahar khelna band — andar hi rakho'
            : 'Children should skip outdoor play entirely today — keep them indoors'
          : c.poor
            ? hi
              ? 'Bacchon ko heavy outdoor play se rok do, bahar sirf zaroori kaam'
              : 'Hold the kids back from outdoor play; outside time only if unavoidable'
            : c.moderate
              ? hi
                ? 'Bacche short spells mein bahar khel sakte hain, par long vigorous play nahi'
                : 'Children can play outside in short spells, but skip long vigorous play'
              : hi
                ? 'Aaj bacchon ke liye khelne ka accha din hai'
                : 'A good-air day — children can play outside normally'
        return [
          `${loc ? `${loc} par ` : ''}AQI ${c.aqi} (${c.cat}) hai — ${kidsAdvice}.`,
          windowLine(ctx),
          hi
            ? 'Sign-in karke Health tab mein members add karo — phir har member ke liye alag guidance milegi (bacche, buzurg, patients).'
            : 'Sign in and add members in the Health tab, and I will turn this into per-person guidance for your kids, seniors and patients.',
        ]
          .filter(Boolean)
          .join(' ')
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
        ? 'Main AERO hoon — AeroGuard ka agentic air copilot. Main live AQI fetch karta hoon (koi bhi Indian place), mask/timing/family guidance deta hoon, cities compare karta hoon, forecast padhta hoon, aur settings (alerts, threshold, home, brain mode) isi chat se badal deta hoon. Do brain: Gemini agent (tools ke saath) aur AERO Lite NLP (offline, zero quota) — /mode se switch karo. Hindi, Hinglish ya English — jo comfortable ho.'
        : 'I am AERO, the agentic air copilot of AeroGuard. I fetch live AQI for any Indian place, guide masks and timing, give family-specific advice (kids, seniors, asthma), plan clean rooms, read forecasts, compare cities, and change your settings (alerts, threshold, home, brain mode) right from this chat. Two brains: the Gemini agent (with tools) and AERO Lite NLP (offline, zero quota) — switch with /mode. Hindi, Hinglish or English — your pick.'

    case 'alerts_status': {
      const a = ctx.alerts
      if (!a) {
        return hi
          ? 'Alert settings main chat se padh nahi pa raha is waqt — /settings bhejo, poora status card mil jayega.'
          : ctx.surface === 'telegram'
            ? 'I could not read your alert settings this second — send /settings and you will get the full status card.'
            : 'Alert settings live per member on the Health tab, and per chat on Telegram (/settings shows the full card).'
      }
      const lines = [
        a.enabled
          ? hi
            ? `Alerts ON hain — limit AQI ${a.threshold}.`
            : `Alerts are ON — threshold AQI ${a.threshold}.`
          : hi
            ? `Alerts OFF hain (limit AQI ${a.threshold} set hai, par bell band hai).`
            : `Alerts are OFF (a threshold of AQI ${a.threshold} is saved, but the bell is muted).`,
        a.home ? hi ? `Watching: ${a.home}.` : `Watching: ${a.home}.` : hi ? 'Home area abhi set nahi hai.' : 'No home area is set yet.',
      ]
      const how =
        ctx.surface === 'telegram'
          ? hi
            ? 'Change karne ke liye: /alerts on|off, /threshold <n>, /location <area>.'
            : 'To change: /alerts on|off, /threshold <number>, /location <place>.'
          : hi
            ? 'Isi chat mein bol do — "alerts on kar do" ya "limit 150 kar do" — main badal dunga.'
            : 'Just tell me here — "turn alerts on" or "set the limit to 150" — and I will apply it.'
      return [...lines, how].join(' ')
    }

    case 'alerts_change':
      return hi
        ? `Alert setup isi chat se ho sakta hai: "alerts on/off" bolo, "limit 150 kar do" kaho, ya /threshold aur /alerts commands use karo. Threshold chalate hi main crossing se pehle ~2 ghante ka heads-up bhi bhejta hoon.`
        : ctx.surface === 'telegram'
          ? 'Alert control is right here: say "alerts on" or "set the limit to 150", or use /alerts and /threshold. Once armed you get breach alerts plus a heads-up ~2 hours before a predicted crossing, and the Sunday report.'
          : 'Alerts live in the bell menu (browser push per device, Telegram fallback) and per family member in the Health tab — or just tell me "set my alert limit to 150" and I will apply it right here.'

    case 'settings_help':
      return ctx.surface === 'telegram'
        ? hi
          ? 'Commands: /aqi [place] · /forecast [place] · /alerts on|off · /threshold <n> · /location <place> · /digest · /settings · /mode auto|gemini|nlp · /tools on|off · /reset · /help. Plain Hinglish bhi chalega — "set limit 150" jaise.'
          : 'Commands: /aqi [place] · /forecast [place] · /alerts on|off · /threshold <n> · /location <place> · /digest · /settings · /mode auto|gemini|nlp · /tools on|off · /reset · /help. Plain language works too — "compare Delhi and Mumbai", "set my limit to 150".'
        : hi
          ? 'Web par: bell icon se alerts, Health tab se members, aur ye chat panel hi command center hai — brain mode (Auto/Gemini/NLP) aur tools switch isi ke header mein hain. Telegram par /help poora command list deta hai.'
          : 'On the web: alerts in the bell menu, family members in the Health tab, and this chat panel is the command centre — brain mode (Auto / Gemini / NLP) and the tools switch live right in its header. On Telegram, /help lists every command.'

    case 'engine_mode': {
      const mode = ctx.brainMode ?? 'auto'
      const engine =
        mode === 'nlp'
          ? hi
            ? 'Abhi AERO Lite (NLP engine) jawab de raha hai — offline, zero quota, instant.'
            : 'AERO Lite (the NLP engine) is answering right now — offline, zero quota, instant.'
          : mode === 'gemini'
            ? hi
              ? 'Gemini agent (tool-using) jawab de raha hai — live fetch aur settings writes iske paas hain.'
              : 'The Gemini agent (tool-using loop) is answering — live fetches and settings writes included.'
            : hi
              ? 'Auto mode: Gemini agent jab tak quota/provider theek hai, warna AERO Lite (NLP) turant sambhal leta hai.'
              : 'Auto mode: the Gemini agent answers while quota and providers are healthy, and AERO Lite (NLP) takes over instantly when they dip.'
      const tools = ctx.toolsEnabled === false
        ? hi ? ' Tools OFF hain — sirf conversation, koi live fetch ya write nahi.' : ' Tools are OFF — conversation only, no live fetches or writes.'
        : ''
      return `${engine}${tools}`
    }

    case 'who_guideline':
      return hi
        ? 'WHO 2021 guideline: 24-ghante PM2.5 = 15 µg/m³ (annual 5) aur PM10 = 45 µg/m³. India ka NAAQS relax hai: PM2.5 24h = 60 µg/m³. Isliye "Indian normal" din bhi WHO par unhealthy ho sakta hai. Tumhara dashboard WHO multiple column mein exactly yahi dikhata hai.'
        : 'WHO 2021 guideline: 24-hour PM2.5 of 15 µg/m³ (annual 5) and PM10 of 45 µg/m³. India\u2019s NAAQS is more relaxed: PM2.5 24h = 60 µg/m³. That gap is why an "Indian normal" day can still be unhealthy by WHO standards — the dashboard\u2019s WHO-multiple column shows exactly that.'

    case 'aqi_scale':
      return hi
        ? 'CPCB National AQI, 0-500, 6 bands: Good 0-50 (green) · Satisfactory 51-100 · Moderate 101-200 (sensitive log careful) · Poor 201-300 (breathing discomfort sabko) · Very Poor 301-400 (illness prolonged exposure par) · Severe 401-500 (healthy logon ko bhi effect).'
        : 'The CPCB National AQI runs 0-500 in 6 bands: Good 0-50 (green) · Satisfactory 51-100 · Moderate 101-200 (sensitive groups take care) · Poor 201-300 (breathing discomfort for most) · Very Poor 301-400 (illness on prolonged exposure) · Severe 401-500 (affects even healthy people).'

    case 'pollutants_info': {
      const dom = ctx.dominant ? hi ? ` Abhi ${loc} mein dominant pollutant ${ctx.dominant} hai.` : ` Right now in ${loc} the dominant pollutant is ${ctx.dominant}.` : ''
      return hi
        ? `PM2.5 = 2.5 micron se patle particles jo lungs ke andar aur blood mein ghus jaate hain (traffic, dust, combustion). PM10 = bade dust particles (naak/galaa irritate). NO2 = diesel vehicles + power plants (inflammation). SO2 = industry + coal. O3 = ground-level smog, dhoop se banta hai. CO = incomplete combustion, indoor chulhe/generator.` +
            dom
        : 'PM2.5 = particles under 2.5 microns that reach deep into the lungs and bloodstream (traffic, dust, combustion). PM10 = coarser dust (nose and throat irritation). NO2 = diesel vehicles and power plants (airway inflammation). SO2 = industry and coal. O3 = ground-level smog formed in sunlight. CO = incomplete combustion, indoors from chulhas/generators.' +
            dom
    }

    case 'weather_impact':
      return [
        hi
          ? 'Mausam ka seedha asar: barish PM ko dhona aur particle count turant girana — par ek chhoti shower ka effect ghanton mein khatam. Tez hawa dispersion badhati hai (safed smog hatata hai), par calm + cold + inversion ke raat ko pollution neeche phas jaata hai — isliye winter raatein sabse kharab hoti hain. Umda humidity + calm = secondary particles aur ban jaate hain.'
          : 'Weather drives it directly: rain washes particles out and AQI can drop fast — but a brief shower\u2019s effect fades within hours. Strong wind disperses smog; calm + cold + night-time inversion traps pollution near the surface, which is why winter nights are the worst. High humidity with calm air helps secondary particles form.',
        ctx.weather ? hi ? `Abhi: ${ctx.weather}.` : `Right now: ${ctx.weather}.` : '',
        ctx.dispersion ? hi ? `Atmosphere: ${ctx.dispersion}` : `Atmosphere: ${ctx.dispersion}` : '',
        windowLine(ctx),
      ]
        .filter(Boolean)
        .join(' ')

    case 'sources_general':
      return hi
        ? 'Indian urban air ke common drivers: vehicles (diesel NO2 + PM), road/construction dust, industry aur coal plants, biomass/chulha cooking, winter mein trash aur crop burning ka season (Oct-Nov N-India mein), aur festival days par crackers. Specific aaj ka cause batana sirf tab jab data/source hi kahe — main tumhara live dominant pollutant zaroor dikha sakta hoon: ' +
            `${ctx.dominant ?? 'dashboard par dekho'}${ctx.dominant ? ` (dominant abhi)` : ''}.`
        : 'Common drivers of Indian urban air: vehicles (diesel NO2 + PM), road and construction dust, industry and coal plants, biomass/chulha cooking, the Oct-Nov crop-burning season in North India, and crackers on festival days. I never claim today\u2019s specific cause unless the data says so — but I can show your live dominant pollutant any time' +
            `${ctx.dominant ? `: right now it is ${ctx.dominant}.` : ' from the dashboard.'}`

    case 'school_day':
      return [
        c.severe
          ? hi ? 'AQI ' + c.aqi + ' par outdoor sports/assembly cancel karwa do aur indoor alternatives rakho — schools usually Severe par classes bhi band kar deti hain.' : `At AQI ${c.aqi} move sports, assembly and recess indoors — schools usually suspend outdoor classes at Severe.`
          : c.poor
            ? hi ? 'AQI ' + c.aqi + ' par sports period subah ki pehli period mat rakho — midday cleaner hota hai. Bacchon ko mask dena school bag mein useful hai.' : `At AQI ${c.aqi} avoid first-period outdoor sports — midday is cleaner. A spare mask in the school bag helps.`
            : hi ? 'AQI ' + c.aqi + ' par school routine theek hai — bas asthmatic bachchon ka inhaler aur school ke PE teacher ko note ready rakho.' : `At AQI ${c.aqi} school routines are fine — just keep asthmatic kids\u2019 inhalers noted with the PT teacher.`,
        windowLine(ctx),
      ]
        .filter(Boolean)
        .join(' ')

    case 'pregnancy':
      return [
        hi
          ? `AQI ${c.aqi} (${c.cat}) par pregnancy ke liye PM2.5 sabse dhyan dene wala factor hai — long exposure low birth weight aur preterm risk se juda hai.`
          : `At AQI ${c.aqi} (${c.cat}) PM2.5 is the factor to watch in pregnancy — sustained exposure is linked to low birth weight and preterm risk.`,
        c.severe || c.poor
          ? hi
            ? 'Practical: bahar ka time cleanest window par rakho, N95 lagao zaroori nikal-je nikal par, ghar ka ek HEPA room sone ke liye, aur daily walk andar (corridor/gym) shift karo.'
            : 'Practical: move outdoor time into the cleanest window, wear an N95 for unavoidable trips, keep one HEPA room for sleeping, and shift daily walks indoors.'
          : hi
            ? 'Is level par normal precautions kaafi hain — heavy exertion near traffic avoid karo.'
            : 'At this level normal precautions are enough — avoid heavy exertion near traffic.',
        hi ? 'Koi bhi breathlessness ya dizziness ho to doctor se turant baat karo.' : 'Any breathlessness or dizziness — check with your doctor promptly.',
      ]
        .filter(Boolean)
        .join(' ')

    case 'bye':
      return pick(
        [
          [
            hi ? 'Theek hai — air badalne par yaad kar lena, main yahin hoon. Apna khayal rakho!' : 'Take care — ping me whenever the air looks doubtful, I am on station.',
            hi ? 'Alvida! Cleanest window dashboard par updated rehti hai — kal phir milte hain.' : 'Bye! The cleanest window stays updated on the dashboard — see you tomorrow.',
          ],
        ],
        seed,
      )

    case 'off_topic':
    default:
      return hi
        ? 'Wo mere zone se bahar hai — main air quality, health guidance, masks, timing aur family safety par expert hoon. Air ke baare mein kuch poochho, turant grounded jawab milega.'
        : 'That one is outside my lane — I specialize in air quality, health guidance, masks, timing and family safety. Ask me anything air-related and you will get a grounded answer.'
  }
}

/* ------------------------------------------------------------ deterministic tool bridge */

/**
 * Free text → agent tool call, WITHOUT any AI model. This is what keeps the
 * agentic features alive when the brain is AERO Lite (NLP mode, quota dry,
 * provider down): the same write tools the Gemini loop uses, planned here
 * deterministically and executed by the caller through executeToolCall.
 *
 * Pure + exported for tests. Conservative: a plan is produced ONLY on
 * unambiguous patterns — anything fuzzy falls through to the intent engine
 * instead of guessing a write. The place string stays RAW; resolution is the
 * tool executor's job (city list + geocoder, with an honest error back).
 */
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
