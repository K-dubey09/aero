/**
 * @module telegram/alerts
 * Proactive messages for the scheduler job `telegram-alerts`: threshold
 * breach ("AQI crossed your limit"), predictive crossing within the next ~3 h
 * (forecastCrossing, sliced in the snapshot's LOCAL wall clock) and the Sunday
 * IST weekly digest for opted-in chats. Anti-spam: one alert per chat per 6 h
 * and one digest per ISO week, both keyed in the DataCache. Never throws — a
 * failing chat only counts toward the summary.
 */

import { db, ensureSchema } from '../db'
import { sendTelegramText } from '../messaging'
import { hourlyFallbackNow, shiftLocalHour } from '../agent'
import { cacheSeen, ALERT_SPAM_GAP_MS, type ChatRow } from './chat-state'
import { snapshotFor, type AirSnapshot } from './snapshot'
import { digestSummary } from './format'
/** IST (UTC+05:30) wall-clock parts — local copy so the bot never imports
 *  the scheduler (which imports this module for the alerts job). */
function istNow(): { weekday: number; minuteOfDay: number } {
  const d = new Date(Date.now() + 330 * 60_000)
  return { weekday: d.getUTCDay(), minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes() }
}

/** Pure + exported for tests: does the next ~3 h forecast cross the chat's limit? */
export function forecastCrossing(snap: AirSnapshot, threshold: number): { hours: number; mean: number } | null {
  // the 3-hour window is sliced in the SNAPSHOT's local wall clock (hourly
  // stamps are local strings; comparing them against UTC epochs shifted the
  // window by 5.5 hours in India)
  const localNow = snap.localTime?.slice(0, 13) ?? hourlyFallbackNow(snap.hourly)
  const horizon = shiftLocalHour(localNow, 3)
  const next3h = snap.hourly.filter(
    (h) => h.aqi != null && h.time.slice(0, 13) > localNow && h.time.slice(0, 13) <= horizon,
  )
  if (next3h.length < 2) return null
  const mean = next3h.reduce((t, h) => t + (h.aqi as number), 0) / next3h.length
  if (mean > threshold && snap.aqi < threshold) {
    return { hours: Math.max(1, next3h.length), mean: Math.round(mean) }
  }
  return null
}

export interface TelegramAlertsSummary {
  chats: number
  evaluated: number
  thresholdAlerts: number
  predictiveAlerts: number
  digests: number
  failed: number
}

/**
 * Scheduled pass over every opted-in Telegram chat: threshold breach,
 * predictive crossing (next ~2-3 h) and the Sunday IST digest. Anti-spam:
 * one alert per chat per 6 h, digest once per ISO week.
 */
export async function runTelegramAlerts(): Promise<TelegramAlertsSummary> {
  const summary: TelegramAlertsSummary = { chats: 0, evaluated: 0, thresholdAlerts: 0, predictiveAlerts: 0, digests: 0, failed: 0 }
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!token) return summary

  let chats: ChatRow[]
  try {
    await ensureSchema()
    const rows = await db.telegramChat.findMany({ where: { alertsEnabled: true } })
    chats = rows.map((r) => ({
      chatId: r.chatId,
      alertsEnabled: r.alertsEnabled,
      threshold: r.threshold,
      locLabel: r.locLabel,
      locLat: r.locLat,
      locLon: r.locLon,
      userId: r.userId,
    }))
  } catch {
    return summary
  }
  summary.chats = chats.length
  if (!chats.length) return summary

  const ist = istNow()
  const isDigestTime = ist.weekday === 0 && ist.minuteOfDay >= 540 // ≥ 09:00 IST Sunday
  const weekKey = (() => {
    const d = new Date()
    const jan1 = new Date(d.getFullYear(), 0, 1)
    const week = Math.ceil(((d.getTime() - jan1.getTime()) / 86_400_000 + jan1.getDay() + 1) / 7)
    return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`
  })()

  for (const chat of chats) {
    if (chat.locLat == null || chat.locLon == null) continue
    summary.evaluated += 1
    try {
      const snap = await snapshotFor({
        lat: chat.locLat,
        lon: chat.locLon,
        label: chat.locLabel ?? 'your location',
        region: '',
      })
      if (!snap) continue

      // 1. threshold breach
      if (snap.aqi >= chat.threshold && !(await cacheSeen(`tg:alert:${chat.chatId}`, ALERT_SPAM_GAP_MS))) {
        const cat = snap.category
        const res = await sendTelegramText(
          chat.chatId,
          [
            `AeroGuard alert — ${snap.label}`,
            `AQI ${snap.aqi} (${cat}) — above your limit of ${chat.threshold}.`,
            snap.dominant ? `Dominant pollutant: ${snap.dominant}.` : '',
            snap.bestWindow ? `Cleanest window ahead: ${snap.bestWindow}.` : '',
            'Cut outdoor time and mask up (N95/FFP2).',
          ].filter(Boolean).join('\n'),
        )
        if (res.ok) summary.thresholdAlerts += 1
        else summary.failed += 1
        continue // one message per pass per chat
      }

      // 2. predictive crossing — "aqi will cross your limit within ~2 hours"
      if (snap.aqi < chat.threshold) {
        const crossing = forecastCrossing(snap, chat.threshold)
        if (crossing && !(await cacheSeen(`tg:predict:${chat.chatId}`, ALERT_SPAM_GAP_MS))) {
          const res = await sendTelegramText(
            chat.chatId,
            [
              `AeroGuard heads-up — ${snap.label}`,
              `AQI is ${snap.aqi} (${snap.category}) now and the model expects ~${crossing.mean} within ${crossing.hours === 1 ? 'about an hour' : `~${crossing.hours} hours`} — past your ${chat.threshold} limit.`,
              'Plan indoor time, or mask up before you head out.',
            ].join('\n'),
          )
          if (res.ok) summary.predictiveAlerts += 1
          else summary.failed += 1
          continue
        }
      }

      // 3. Sunday weekly digest (once per week per chat)
      if (isDigestTime && !(await cacheSeen(`tg:digest:${chat.chatId}:${weekKey}`, 7 * 24 * 60 * 60_000))) {
        const res = await sendTelegramText(
          chat.chatId,
          `${digestSummary(snap)}\n\nTip: /threshold to tune your limit, /alerts off to pause.`,
        )
        if (res.ok) summary.digests += 1
        else summary.failed += 1
      }
    } catch {
      summary.failed += 1
    }
  }
  return summary
}
