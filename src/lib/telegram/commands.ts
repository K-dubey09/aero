/**
 * @module telegram/commands
 * Slash-command handlers (/start /help /aqi /forecast /alerts /threshold
 * /location /digest /settings /mode /tools /reset /stop). Each returns the
 * reply text for the chat, or null when the input is not a command (the
 * natural-language pipeline takes over). Settings commands write through the
 * same user-settings store the web app uses, so control-plane edits stay in
 * sync both ways; /start accepts a "Connect Telegram" deep-link code.
 */

import { db } from '../db'
import { executeToolCall } from '../agent'
import { loadAgentSettings, saveAgentSettings, describeSettings, type BrainMode } from '../user-settings'
import { telegramSubject, type ChatRow } from './chat-state'
import { consumeTelegramLinkCode } from './linking'
import { extractPlaceQuery, placeFor, resolvePlace } from './place'
import { snapshotWithRetry } from './snapshot'
import { snapSummary, forecastSummary, digestSummary } from './format'
export function helpText(): string {
  return [
    'AeroGuard bot — India\'s air, on demand (CPCB NAQI, 0-500).',
    '',
    'Commands:',
    '/aqi [place] — live AQI now ("aqi in Crossing Republik")',
    '/forecast [place] — next 6-24 hours',
    '/alerts on|off — threshold + predictive alerts to this chat',
    '/threshold <number> — your AQI limit (default 200)',
    '/location <place> — set this chat\'s home location',
    '/digest — your weekly air report now',
    '/settings — full status card (brain, tools, alerts, home)',
    '/mode auto|gemini|nlp — pick the answering brain',
    '/tools on|off — allow the agent live fetches + settings writes',
    '/reset — forget this conversation\'s memory',
    '/help — this menu',
    '',
    'Connected from the app? Alert settings sync both ways — change them here (/alerts, /threshold, /location) or in the web app, they stay in step.',
    '',
    'Or just ask in plain words — I am an agent now: "compare Delhi and Mumbai", "will AQI cross 300 tonight in Ghaziabad?", "set my alert limit to 150", "should the kids play outside?" — English, Hindi, Hinglish all work. Settings work in plain language too ("alerts off", "nlp mode karo").',
    '',
    'First time? Set your area once: /location Ghaziabad — then /alerts on. Or send /settings to see everything at once.',
  ].join('\n')
}

/** Map a /mode argument (aliases included) to a BrainMode, or null. Pure. */
export function modeFromArg(arg: string): BrainMode | null {
  const a = (arg ?? '').trim().toLowerCase()
  if (/^(auto|automatic|hybrid|default|normal|dono|both)$/.test(a)) return 'auto'
  // the remote agent was retired as a user-facing brain in v4.4 — gemini
  // aliases land on Auto, which now runs the on-device SLM
  if (/^(gemini|ai|agent|smart|google)$/.test(a)) return 'auto'
  if (/^(nlp|lite|offline|basic|fast|simple)$/.test(a)) return 'nlp'
  return null
}

export async function replyForCommand(chat: ChatRow, raw: string, settings: Awaited<ReturnType<typeof loadAgentSettings>>): Promise<string | null> {
  const [cmdRaw, ...rest] = raw.trim().split(/\s+/)
  const cmd = cmdRaw.toLowerCase().replace(/@.*$/, '') // strip @botname suffix
  const arg = rest.join(' ').trim()

  switch (cmd) {
    case '/start': {
      // deep link from the web app: /start <CODE> binds this chat to the account
      const argCode = arg.trim()
      if (/^[A-Z0-9]{6,10}$/i.test(argCode)) {
        const res = await consumeTelegramLinkCode(argCode, chat.chatId)
        if (res.ok) {
          const lines = ['Connected! This chat is now linked to your AeroGuard account.', '']
          if (res.location && res.alertsOn) {
            lines.push(
              `Watching ${res.location} right now — alerts are ON (threshold ${res.threshold ?? 200}).`,
              '',
            )
          } else if (res.location) {
            lines.push(`Home area: ${res.location}. Send /alerts on to start watching it.`, '')
          } else {
            lines.push('Set your home area once: /location <your area> — then /alerts on.', '')
          }
          lines.push(
            'Alert settings edited in the web app show up in this chat — and /alerts, /threshold, /location here update the app.',
            'Ask anything, any style: "aqi abhi kaisa hai?", "forecast for tomorrow", "should the kids play outside?"',
          )
          return lines.join('\n')
        }
        const why =
          res.reason === 'expired'
            ? 'That connect code expired (codes live 15 minutes).'
            : res.reason === 'already-used'
              ? 'That connect code was already used.'
              : 'I could not match that connect code.'
        return `${why} Open the AeroGuard web app → bell icon → Telegram assistant → Connect, and try again.`
      }
      return [
        'AeroGuard at your service — pinpoint CPCB air quality for any place in India, right here in chat.',
        '',
        'Quick setup: /location <your area>  then  /alerts on',
        'Then simply ask: "aqi abhi kaisa hai?", "forecast for tomorrow", "should the kids play outside?"',
        '',
        'Tip: connect this chat to your AeroGuard account from the web app (bell icon → Telegram assistant) and your alert settings sync both ways.',
        '',
        helpText(),
      ].join('\n')
    }
    case '/help':
      return helpText()
    case '/aqi': {
      const place = await placeFor(chat, extractPlaceQuery(arg) ?? (arg.trim() || null))
      if (!place) return 'Tell me a place — try "/aqi Ghaziabad" or "/aqi in Noida Sector 62".'
      const snap = await snapshotWithRetry(place)
      return snap ? snapSummary(snap) : `Could not read air data for ${place.label} right now — try again in a minute.`
    }
    case '/forecast': {
      const place = await placeFor(chat, extractPlaceQuery(arg) ?? (arg.trim() || null))
      if (!place) return 'Tell me a place — try "/forecast Ghaziabad".'
      const snap = await snapshotWithRetry(place)
      return snap ? forecastSummary(snap) : `Could not read air data for ${place.label} right now.`
    }
    case '/alerts': {
      const mode = arg.toLowerCase()
      if (mode === 'on' || mode === 'start') {
        if (chat.locLat == null) return 'Set your home location first: /location <place> — then alerts know which air to watch.'
        await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { alertsEnabled: true, updatedAt: new Date().toISOString() } })
        return `Alerts ON. I will message this chat when AQI crosses ${chat.threshold} at ${chat.locLabel}, plus a heads-up ~2 hours before a predicted crossing and a Sunday weekly report.`
      }
      if (mode === 'off' || mode === 'stop') {
        await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { alertsEnabled: false, updatedAt: new Date().toISOString() } })
        return 'Alerts OFF for this chat. /alerts on to re-enable.'
      }
      return `Alerts are currently ${chat.alertsEnabled ? 'ON' : 'OFF'} (threshold ${chat.threshold}${chat.locLabel ? `, home ${chat.locLabel}` : ''}). Change with "/alerts on", "/alerts off", "/threshold <n>".`
    }
    case '/threshold': {
      const n = Number.parseInt(arg, 10)
      if (!Number.isFinite(n) || n < 30 || n > 480) {
        return 'Pick a number between 30 and 480 on the CPCB scale — e.g. "/threshold 200" (Poor start) or "/threshold 100" (stricter).'
      }
      await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { threshold: n, updatedAt: new Date().toISOString() } })
      return `Threshold set to AQI ${n}. I will alert this chat when the air at your location crosses it${chat.alertsEnabled ? '' : ' (alerts are currently OFF — "/alerts on" to enable)'}.`
    }
    case '/location': {
      if (!arg) return 'Usage: /location <place> — e.g. "/location Crossing Republik" or "/location Delhi".'
      const place = await resolvePlace(arg)
      if (!place) return `Could not find "${arg}". Try a nearby city or landmark name.`
      await db.telegramChat.update({
        where: { chatId: chat.chatId },
        data: { locLabel: `${place.label}${place.region ? `, ${place.region}` : ''}`, locLat: place.lat, locLon: place.lon, updatedAt: new Date().toISOString() },
      })
      return `Home location set: ${place.label}${place.region ? `, ${place.region}` : ''}. Now "/alerts on" to watch it, or ask "aqi abhi kaisa hai?" any time.`
    }
    case '/digest': {
      const place = await placeFor(chat, null)
      if (!place) return 'Set a home location first: /location <place>.'
      const snap = await snapshotWithRetry(place)
      return snap ? digestSummary(snap) : 'Air data is not answering right now — try again shortly.'
    }
    case '/settings': {
      const lines = [
        'AERO control panel — this chat',
        '',
        ...describeSettings(settings),
        `Alerts: ${chat.alertsEnabled ? 'ON' : 'OFF'} · threshold AQI ${chat.threshold}${chat.locLabel ? ` · home ${chat.locLabel}` : ''}`,
        '',
        'Switch the brain with /mode auto|nlp — Auto (default) answers with the on-device SLM grounded in our live AQI database; NLP is the instant deterministic engine. Both are zero remote quota.',
        settings.toolsEnabled
          ? 'Everything is set — just ask: "compare Delhi and Mumbai", "set my limit to 150", "alerts off".'
          : 'Tools are OFF: I answer conversation-only right now — /tools on to re-enable live fetches and settings writes.',
      ]
      return lines.join('\n')
    }
    case '/mode': {
      const subject = telegramSubject(chat)
      if (!arg) {
        return [
          `Current brain mode: ${settings.brainMode.toUpperCase()}.`,
          '',
          'auto — the on-device SLM answers, grounded in our live AQI database via RAG (recommended, zero remote quota)',
          'nlp — always the deterministic NLP engine: instant, still runs tools',
          '',
          'Switch: "/mode auto" or "/mode nlp". (Gemini was retired in v4.4 — Auto runs the on-device SLM now.)',
        ].join('\n')
      }
      const mode = modeFromArg(arg)
      if (!mode) return 'Pick one: "/mode auto", "/mode nlp".'
      const retiredAsk = /^(gemini|ai|agent|smart|google)$/i.test(arg.trim())
      const saved = await saveAgentSettings(subject, { brainMode: mode })
      const note = retiredAsk
        ? 'Gemini was retired as an answering brain in v4.4 — Auto now runs the on-device SLM (≤150 MB, zero remote quota) grounded in our own live data.'
        : mode === 'auto'
          ? 'The on-device SLM answers, grounded in our live AQI database via RAG — zero remote quota, tools included.'
          : 'Deterministic engine — instant answers, tools still work.'
      return `Brain mode set to ${mode.toUpperCase()}${saved.persisted ? '' : ' (not saved to the database — retry shortly)'}. ${note}`
    }
    case '/tools': {
      const subject = telegramSubject(chat)
      if (!arg) {
        return settings.toolsEnabled
          ? 'Agent tools are ON — I can fetch any Indian place live and change your settings from this chat. Send "/tools off" to lock me to conversation-only.'
          : 'Agent tools are OFF — conversation-only answers, no live fetches or writes. Send "/tools on" to unlock.'
      }
      const on = /^(on|enable|chalu|shuru)$/i.test(arg)
      const off = /^(off|disable|band)$/i.test(arg)
      if (!on && !off) return 'Usage: /tools on  or  /tools off.'
      const saved = await saveAgentSettings(subject, { toolsEnabled: on })
      return on
        ? `Agent tools ON${saved.persisted ? '' : ' (not saved to the database — retry shortly)'} — live fetches and settings writes are allowed again.`
        : `Agent tools OFF${saved.persisted ? '' : ' (not saved to the database — retry shortly)'} — conversation-only. Commands like /threshold and /alerts keep working.`
    }
    case '/reset': {
      const subject = telegramSubject(chat)
      const { result } = await executeToolCall(subject, 'reset_memory', {})
      const r = result as { ok?: boolean; forgotten?: boolean }
      return r?.ok
        ? 'Memory cleared — fresh start. This conversation\'s history is forgotten; settings (alerts, threshold, home, mode) stay as they are.'
        : 'I could not clear the memory just now (the database blinked) — try again in a few seconds.'
    }
    case '/stop':
      await db.telegramChat.update({ where: { chatId: chat.chatId }, data: { alertsEnabled: false, updatedAt: new Date().toISOString() } })
      return 'Alerts OFF for this chat.'
    default:
      return null // not a command — natural language path
  }
}
