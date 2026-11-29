/**
 * Family shield alerts — Web Push (PWA) notifications when the AQI at a
 * member's own location crosses their personal threshold.
 *
 * Design constraints, honoured end-to-end:
 *  - thresholds are per member (set in the Health tab, 50-500)
 *  - alerts are evaluated ONLY against data already in the backend DataCache —
 *    the engine never calls Open-Meteo, so alert checks cost nothing upstream
 *  - the same member cannot be re-alerted within 6 hours (AlertLog ledger)
 *  - VAPID keys are generated once, stored in the Setting table, and reused —
 *    push works with zero configuration on a fresh deployment
 *  - dead endpoints (404/410 from the push service) are pruned automatically
 *
 * Pure helpers are exported for unit tests.
 */
import { randomUUID } from 'crypto'
import { generateVAPIDKeys, sendNotification } from 'web-push'
import { db, ensureSchema } from './db'
import { airCacheKey } from './data-store'
import type { HourlyPoint } from './analytics'
import type { ChannelTarget } from './messaging'

/* ------------------------------------------------------------ pure helpers */

/**
 * A member becomes alertable only when a threshold was set explicitly.
 * Type predicate: after this check the three alert fields are non-null, so
 * call sites can use them without non-null assertions.
 */
export function isAlertable<T extends { alertThreshold?: number | null; locLat?: number | null; locLon?: number | null }>(
  member: T,
): member is T & { alertThreshold: number; locLat: number; locLon: number } {
  return (
    member.alertThreshold != null &&
    Number.isFinite(member.alertThreshold) &&
    member.locLat != null &&
    member.locLon != null
  )
}

/**
 * Crossing rule: AQI at/above threshold AND no alert for this member within
 * the anti-spam window.
 */
export function shouldAlert(
  aqi: number,
  threshold: number,
  lastSentAt: number | null,
  now = Date.now(),
  cooldownMs = 6 * 60 * 60_000,
): boolean {
  if (!Number.isFinite(aqi) || !Number.isFinite(threshold)) return false
  if (aqi < threshold) return false
  if (lastSentAt != null && now - lastSentAt < cooldownMs) return false
  return true
}

/**
 * TREND-BASED PREDICTION — "2 ghante mein aapki limit cross hogi".
 *
 * Scans the hourly forecast ALREADY STORED in the backend snapshot (no
 * upstream call) and reports the first hour inside the horizon where the
 * AQI reaches the member's personal limit. Pure — unit-tested.
 */
export interface PredictedCrossing {
  /** hours from now until the crossing (1 = the next hour) */
  hoursAhead: number
  /** the AQI value forecast at the crossing hour */
  aqi: number
  /** local time label of the crossing hour ("2026-11-29T18:00") */
  time: string
}

export function predictCrossing(
  hourly: HourlyPoint[] | undefined,
  nowIndex: number,
  threshold: number,
  horizonHours = 6,
  currentAqi?: number,
): PredictedCrossing | null {
  if (!Array.isArray(hourly) || !Number.isFinite(nowIndex) || !Number.isFinite(threshold)) return null
  if (currentAqi != null && currentAqi >= threshold) return null // already crossed — threshold alert handles it
  const start = Math.max(1, nowIndex + 1) // future hours only
  for (let i = start; i <= nowIndex + horizonHours && i < hourly.length; i++) {
    const aqi = hourly[i]?.aqi
    if (Number.isFinite(aqi) && (aqi as number) >= threshold) {
      return { hoursAhead: i - nowIndex, aqi: aqi as number, time: hourly[i]?.time ?? '' }
    }
  }
  return null
}

export function predictiveAlertText(
  memberName: string,
  crossing: PredictedCrossing,
  threshold: number,
  place: string | null,
): { title: string; body: string } {
  const where = place ? ` at ${place}` : ''
  const h = crossing.hoursAhead === 1 ? '~1 hour' : `~${crossing.hoursAhead} hours`
  return {
    title: `${memberName}: AQI ${crossing.aqi} will cross your ${threshold} limit in ${h}${where}`,
    body: `Forecast shows the air worsening — plan the next ${crossing.hoursAhead} h indoors if possible, and keep masks ready.`,
  }
}

const CATEGORY_HINT: Array<[number, string]> = [
  [401, 'Severe air — stay indoors as much as possible.'],
  [301, 'Very poor air — masks are essential outdoors.'],
  [201, 'Poor air — sensitive members should stay in today.'],
  [101, 'Moderate air — keep exertion light outside.'],
  [0, 'Air crossed your personal limit — plan outdoor time carefully.'],
]

export function alertText(memberName: string, aqi: number, threshold: number, place: string | null): { title: string; body: string } {
  const hint = CATEGORY_HINT.find(([floor]) => aqi >= floor)?.[1] ?? CATEGORY_HINT[CATEGORY_HINT.length - 1][1]
  const where = place ? ` at ${place}` : ''
  return {
    title: `${memberName}: AQI ${aqi} crossed your ${threshold} limit${where}`,
    body: hint,
  }
}

/** Browser VAPID applicationServerKey expects base64-url without padding. */
export function base64UrlToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/* ------------------------------------------------------------ runtime layer */

interface VapidPair {
  publicKey: string
  privateKey: string
}

/** Load (or lazily create + persist) the deployment's VAPID keypair. */
export async function getVapidKeys(): Promise<VapidPair> {
  await ensureSchema()
  const row = await db.setting.findUnique({ where: { key: 'vapid' } })
  if (row) {
    try {
      const pair = JSON.parse(row.value) as VapidPair
      if (pair?.publicKey && pair?.privateKey) return pair
    } catch { /* regenerate below */ }
  }
  const pair = generateVAPIDKeys()
  await db.setting.upsert({
    where: { key: 'vapid' },
    create: { key: 'vapid', value: JSON.stringify(pair) },
    update: { value: JSON.stringify(pair) },
  })
  return pair
}

function vapidDetails(): Promise<{ subject: string; publicKey: string; privateKey: string }> {
  return getVapidKeys().then((p) => ({
    subject: process.env.ALERT_CONTACT ?? 'mailto:alerts@aeroguard.app',
    publicKey: p.publicKey,
    privateKey: p.privateKey,
  }))
}

export interface PushPayload {
  title: string
  body: string
  url?: string
  tag?: string
}

/** Send a push to every device of a user; prunes endpoints the service rejected. */
export async function sendUserPush(userId: string, payload: PushPayload): Promise<number> {
  let delivered = 0
  try {
    await ensureSchema()
    const subs = await db.pushSubscription.findMany({ where: { userId } })
    if (!subs.length) return 0
    const details = await vapidDetails()
    const body = JSON.stringify(payload)

    for (const sub of subs) {
      try {
        await sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          body,
          // web-push reads options.vapidDetails (not the flat object) — a flat
          // object silently made the library fall back to random per-call keys
          { vapidDetails: details },
        )
        delivered++
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode
        if (status === 404 || status === 410) {
          // subscription expired/uninstalled — prune it
          await db.pushSubscription.deleteMany({ where: { id: sub.id, userId } }).catch(() => undefined)
        } else {
          console.warn('[alerts] push failed:', err instanceof Error ? err.message : err)
        }
      }
    }
  } catch (err) {
    console.warn('[alerts] sendUserPush failed:', err instanceof Error ? err.message : err)
  }
  return delivered
}

interface AlertMember {
  id: string
  userId: string
  name: string // decrypted
  alertThreshold: number | null
  locLat: number | null
  locLon: number | null
  locLabel: string | null // decrypted
}

export interface AlertRunResult {
  checked: number
  sent: number
  /** trend-based predictive alerts delivered ("crossing your limit in ~N h") */
  predicted: number
  /** messages delivered through Telegram when the browser was unreachable */
  channelFallbacks: number
  skippedNoData: number
  details: Array<{ member: string; aqi: number; threshold: number; delivered: number }>
}

/** Decrypted, deduped fallback channels of one account (browser-closed backup). */
async function channelsForUser(userId: string): Promise<ChannelTarget[]> {
  try {
    const rows = await db.alertChannel.findMany({ where: { userId } })
    if (!rows.length) return []
    const { decryptField } = await import('./crypto')
    return rows
      .filter((r) => r.kind === 'telegram')
      .map((r) => ({ kind: r.kind as ChannelTarget['kind'], target: decryptField(r.target) }))
      .filter((t) => Boolean(t.target))
  } catch {
    return []
  }
}

interface DispatchOutcome {
  delivered: number
  channelFallbacks: number
}

/**
 * Deliver one alert: Web Push to every device first; when NO device received
 * it (browser closed / no subscriber), the Telegram fallback fires.
 */
async function dispatchAlert(userId: string, payload: { title: string; body: string; url?: string; tag?: string }): Promise<DispatchOutcome> {
  const delivered = await sendUserPush(userId, payload)
  if (delivered > 0) return { delivered, channelFallbacks: 0 }

  // browser unreachable — try the second channel
  try {
    const { deliverToChannels } = await import('./messaging')
    const results = await deliverToChannels(payload.title, payload.body, await channelsForUser(userId))
    const ok = results.filter((r) => r.ok).length
    return { delivered: ok, channelFallbacks: ok }
  } catch {
    return { delivered: 0, channelFallbacks: 0 }
  }
}

/** How old a cached air snapshot may be to ground an alert (freshness guard). */
const MAX_SNAPSHOT_AGE_MS = 3 * 60 * 60_000
/** Predictive alerts fire at most once per member per 12 h. */
const PREDICTIVE_COOLDOWN_MS = 12 * 60 * 60_000
/** How far ahead the forecast crossing scan looks. */
const PREDICTIVE_HORIZON_H = 6

/**
 * Evaluate every alertable member against the cached air data.
 * Called by the periodic refresher and the cron prefetch — never fetches.
 */
export async function evaluateAlerts(now = Date.now()): Promise<AlertRunResult> {
  const result: AlertRunResult = { checked: 0, sent: 0, predicted: 0, channelFallbacks: 0, skippedNoData: 0, details: [] }
  try {
    await ensureSchema()
    const members = await db.familyMember.findMany({
      where: { alertThreshold: { not: null } },
    })
    for (const row of members) {
      const member: AlertMember = {
        id: row.id,
        userId: row.userId,
        name: row.name, // engine callers may pass decrypted; raw here is ciphertext — see below
        alertThreshold: row.alertThreshold,
        locLat: row.locLat,
        locLon: row.locLon,
        locLabel: row.locLabel,
      }
      if (!isAlertable(member)) continue
      result.checked++

      // read the snapshot from the backend cache ONLY — no upstream calls
      const snap = await db.dataCache.findUnique({ where: { key: airCacheKey(member.locLat, member.locLon) } })
      if (!snap || now - (Date.parse(snap.updatedAt) || 0) > MAX_SNAPSHOT_AGE_MS) {
        result.skippedNoData++
        continue
      }
      let aqi: number | null = null
      let hourly: HourlyPoint[] | undefined
      let nowIndex = 0
      try {
        const payload = JSON.parse(snap.payload) as { aqi?: number; hourly?: HourlyPoint[]; nowIndex?: number }
        aqi = payload.aqi ?? null
        hourly = payload.hourly
        nowIndex = typeof payload.nowIndex === 'number' ? payload.nowIndex : 0
      } catch {
        continue
      }
      if (aqi == null || !Number.isFinite(aqi)) continue

      const { decryptField } = await import('./crypto')
      const name = decryptField(member.name) || 'Family member'
      const place = member.locLabel ? decryptField(member.locLabel) : null

      // ---- 1. TREND-BASED PREDICTIVE ALERT --------------------------------
      // current air is still below the limit but the stored forecast shows the
      // personal threshold being crossed within the horizon — warn early, at
      // most once per 12 h, using the AlertLog ledger with kind='predictive'.
      const crossing = predictCrossing(hourly, nowIndex, member.alertThreshold, PREDICTIVE_HORIZON_H, aqi)
      if (crossing) {
        const lastPredictive = await db.alertLog.findFirst({
          where: { memberId: member.id, kind: 'predictive' },
          orderBy: { sentAt: 'desc' },
        })
        const lastPredictiveAt = lastPredictive ? (Date.parse(lastPredictive.sentAt) || null) : null
        if (lastPredictiveAt == null || now - lastPredictiveAt >= PREDICTIVE_COOLDOWN_MS) {
          const text = predictiveAlertText(name, crossing, member.alertThreshold, place)
          const out = await dispatchAlert(member.userId, {
            title: text.title,
            body: text.body,
            url: '/?tab=forecast',
            tag: `aero-predict-${member.id}`,
          })
          result.predicted++
          result.channelFallbacks += out.channelFallbacks
          await db.alertLog.create({
            data: {
              id: randomUUID(),
              userId: member.userId,
              memberId: member.id,
              aqi: Math.round(crossing.aqi),
              threshold: member.alertThreshold,
              kind: 'predictive',
              sentAt: new Date(now).toISOString(),
            },
          })
        }
      }

      // ---- 2. THRESHOLD ALERT (already crossed) ---------------------------
      const last = await db.alertLog.findFirst({
        where: { memberId: member.id, kind: 'threshold' },
        orderBy: { sentAt: 'desc' },
      })
      const lastSentAt = last ? (Date.parse(last.sentAt) || null) : null
      if (!shouldAlert(aqi, member.alertThreshold, lastSentAt, now)) continue

      const text = alertText(name, Math.round(aqi), member.alertThreshold, place)
      const out = await dispatchAlert(member.userId, {
        title: text.title,
        body: text.body,
        url: '/?tab=health',
        tag: `aero-member-${member.id}`,
      })
      result.sent++
      result.channelFallbacks += out.channelFallbacks
      result.details.push({ member: name, aqi: Math.round(aqi), threshold: member.alertThreshold, delivered: out.delivered })
      await db.alertLog.create({
        data: {
          id: randomUUID(),
          userId: member.userId,
          memberId: member.id,
          aqi: Math.round(aqi),
          threshold: member.alertThreshold,
          kind: 'threshold',
          sentAt: new Date(now).toISOString(),
        },
      })
    }
  } catch (err) {
    console.warn('[alerts] evaluation failed:', err instanceof Error ? err.message : err)
  }
  return result
}
