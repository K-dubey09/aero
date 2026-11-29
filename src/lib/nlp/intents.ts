/**
 * @module nlp/intents
 * Intent classification for the AERO Lite NLP engine: the NlpIntent union
 * (30+ intents), weighted keyword scoring (classifyIntent) with one-turn
 * inheritance for short follow-ups, and isRewritableIntent — the SLM-first
 * policy gate that marks which intents may be model-composed (tool writes,
 * greetings and chat mechanics stay instant and deterministic).
 */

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
