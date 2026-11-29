/**
 * @module nlp/replies
 * The deterministic reply engine of AERO Lite: replyFor renders the full
 * answer for a classified intent, grounded in the NlpContext (live AQI block,
 * family members, trend, best window). Falls back to honest degraded answers
 * when no snapshot arrived; control-plane/static-knowledge cases delegate to
 * control-replies with the same shared locals. Deterministic per
 * question+context (stable seed) so replies stay cacheable.
 */

import { catOf, worstFor, place, trendLine, noData, windowLine, pick, maskRec } from './context'
import { degradedReply } from './degraded'
import { controlReplyFor } from './control-replies'
import { type NlpIntent } from './intents'
import type { NlpContext, NlpLang } from './types'

export function replyFor(intent: NlpIntent, ctx: NlpContext, lang: NlpLang, seed: string): string {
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


    case 'alerts_status':
    case 'alerts_change':
    case 'settings_help':
    case 'engine_mode':
    case 'who_guideline':
    case 'aqi_scale':
    case 'pollutants_info':
    case 'weather_impact':
    case 'sources_general':
    case 'school_day':
    case 'pregnancy':
    case 'bye':
      // control-plane + static-knowledge answers — same cases, verbatim
      // bodies — live in ./control-replies
      return controlReplyFor(intent, ctx, lang, seed, c, loc)

    case 'off_topic':
    default:
      return hi
        ? 'Wo mere zone se bahar hai — main air quality, health guidance, masks, timing aur family safety par expert hoon. Air ke baare mein kuch poochho, turant grounded jawab milega.'
        : 'That one is outside my lane — I specialize in air quality, health guidance, masks, timing and family safety. Ask me anything air-related and you will get a grounded answer.'
  }
}
