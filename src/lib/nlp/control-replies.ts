/**
 * @module nlp/control-replies
 * Control-plane and static-knowledge replies of the AERO Lite engine: alert
 * status/setup, settings help, engine-mode status, WHO/AQI-scale/pollutant/
 * weather/source knowledge, school-day and pregnancy guidance, goodbyes.
 * Dispatched from replies.replyFor with the shared context locals passed in —
 * the case bodies are verbatim from the original engine.
 */

import { catOf, windowLine, pick } from './context'
import { type NlpIntent } from './intents'
import type { NlpContext, NlpLang } from './types'

export function controlReplyFor(
  intent: Extract<NlpIntent, 'alerts_status' | 'alerts_change' | 'settings_help' | 'engine_mode' | 'who_guideline' | 'aqi_scale' | 'pollutants_info' | 'weather_impact' | 'sources_general' | 'school_day' | 'pregnancy' | 'bye'>,
  ctx: NlpContext,
  lang: NlpLang,
  seed: string,
  c: ReturnType<typeof catOf>,
  loc: string,
): string {
  const hi = lang === 'hinglish'

  switch (intent) {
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
  }
}
