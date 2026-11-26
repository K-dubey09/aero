/**
 * Per-member WEEKLY DIGEST — every Sunday the household receives one exposure
 * summary per member ("Sunday ko hafte ki exposure summary").
 *
 * Grounded ONLY in the backend cache (the snapshot's daily aggregates already
 * stored by the data plane — zero upstream calls, zero AI calls by default):
 *   - average AQI the member breathed this week
 *   - worst day (label + AQI) and cleanest day
 *   - how many days sat in Poor-or-worse air / above the member's own limit
 *   - a one-line next-week posture derived from the current trend
 *
 * Delivered through Web Push first, then the Telegram/WhatsApp fallback.
 * The run is idempotent per ISO week (Setting "digest:lastRun") and per
 * member (AlertLog kind='digest', 6-day cooldown).
 *
 * Pure helpers are exported for unit tests.
 */
import { randomUUID } from 'crypto'
import { db, ensureSchema } from './db'
import { airCacheKey } from './data-store'
import { sendUserPush } from './alerts'
import type { ChannelTarget } from './messaging'

export interface DailyPoint {
  date: string
  label: string
  aqi: number
  max: number
  category: string
  hex: string
  isPast: boolean
}

export interface WeeklySummary {
  days: number
  avgAqi: number
  worstDay: { label: string; aqi: number } | null
  bestDay: { label: string; aqi: number } | null
  poorOrWorseDays: number
  daysAboveLimit: number
  /** plain-English posture line derived from the numbers */
  verdict: string
}

/** Deterministic weekly exposure summary — pure, unit-tested. */
export function weeklySummary(daily: DailyPoint[], threshold: number | null): WeeklySummary {
  const past = (Array.isArray(daily) ? daily : []).filter((d) => d && d.isPast && Number.isFinite(d.aqi))
  if (!past.length) {
    return { days: 0, avgAqi: 0, worstDay: null, bestDay: null, poorOrWorseDays: 0, daysAboveLimit: 0, verdict: 'No stored daily data for this week yet.' }
  }
  const week = past.slice(-7)
  const avgAqi = Math.round(week.reduce((s, d) => s + d.aqi, 0) / week.length)
  const worstDay = week.reduce<{ label: string; aqi: number } | null>((w, d) => (!w || d.aqi > w.aqi ? { label: d.label, aqi: d.aqi } : w), null)
  const bestDay = week.reduce<{ label: string; aqi: number } | null>((b, d) => (!b || d.aqi < b.aqi ? { label: d.label, aqi: d.aqi } : b), null)
  const poorOrWorseDays = week.filter((d) => d.aqi > 200).length
  const daysAboveLimit = threshold != null ? week.filter((d) => d.aqi > threshold).length : 0

  const verdict =
    avgAqi > 300 ? 'Severe exposure week — protect the household and watch respiratory symptoms.'
      : avgAqi > 200 ? 'Poor exposure week — masks outdoors and purified indoor air earned their keep.'
        : avgAqi > 100 ? 'Moderate exposure week — the sensitive members felt the bad days.'
          : 'A largely clean week — good air days for the whole household.'
  return { days: week.length, avgAqi, worstDay, bestDay, poorOrWorseDays, daysAboveLimit, verdict }
}

/** The notification text for one member's weekly digest. */
export function digestText(
  memberName: string,
  summary: WeeklySummary,
  place: string | null,
  threshold: number | null,
): { title: string; body: string } {
  const where = place ? ` at ${place}` : ''
  const worst = summary.worstDay ? `${summary.worstDay.label} (AQI ${summary.worstDay.aqi})` : 'n/a'
  const best = summary.bestDay ? `${summary.bestDay.label} (AQI ${summary.bestDay.aqi})` : 'n/a'
  const above = threshold != null ? ` ${summary.daysAboveLimit} day(s) crossed your ${threshold} limit.` : ''
  return {
    title: `${memberName}'s week${where}: avg AQI ${summary.avgAqi}`,
    body: `Worst: ${worst} · Cleanest: ${best} · Poor-or-worse days: ${summary.poorOrWorseDays}.${above} ${summary.verdict}`,
  }
}

/** ISO week key (e.g. "2026-W48") — one digest run per week, worldwide. */
export function isoWeekKey(now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

/* ------------------------------------------------------------ runtime layer */

/** Decrypted fallback channels of one account. */
async function channelsForUser(userId: string): Promise<ChannelTarget[]> {
  try {
    const rows = await db.alertChannel.findMany({ where: { userId } })
    const { decryptField } = await import('./crypto')
    return rows
      .filter((r) => r.kind === 'telegram' || r.kind === 'whatsapp')
      .map((r) => ({ kind: r.kind as ChannelTarget['kind'], target: decryptField(r.target) }))
      .filter((t) => Boolean(t.target))
  } catch {
    return []
  }
}

export interface DigestRunResult {
  ran: boolean
  reason?: string
  week: string
  members: number
  delivered: number
  channelFallbacks: number
  details: Array<{ member: string; avgAqi: number; delivered: number }>
}

/**
 * Run the weekly digest for every member with a location. Idempotent per
 * ISO week; safe to call from cron, GH Actions or a manual ops button.
 */
export async function runWeeklyDigest(now = Date.now()): Promise<DigestRunResult> {
  const week = isoWeekKey(new Date(now))
  const out: DigestRunResult = { ran: false, week, members: 0, delivered: 0, channelFallbacks: 0, details: [] }
  try {
    await ensureSchema()

    // idempotency — one run per ISO week
    const last = await db.setting.findUnique({ where: { key: 'digest:lastRun' } })
    if (last?.value === week) {
      out.reason = `Digest for ${week} was already delivered`
      return out
    }

    const members = await db.familyMember.findMany()
    const { decryptField } = await import('./crypto')

    for (const row of members) {
      if (row.locLat == null || row.locLon == null) continue
      out.members++

      // per-member dedupe window (6 days) — guards manual double runs
      const lastDigest = await db.alertLog.findFirst({
        where: { memberId: row.id, kind: 'digest' },
        orderBy: { sentAt: 'desc' },
      })
      if (lastDigest && now - Number(lastDigest.sentAt) < 6 * 24 * 60 * 60_000) continue

      const snap = await db.dataCache.findUnique({ where: { key: airCacheKey(row.locLat, row.locLon) } })
      if (!snap) continue
      let daily: DailyPoint[] = []
      try {
        daily = (JSON.parse(snap.payload) as { daily?: DailyPoint[] }).daily ?? []
      } catch {
        continue
      }
      const threshold = row.alertThreshold ?? null
      const summary = weeklySummary(daily, threshold)
      if (!summary.days) continue

      const name = decryptField(row.name) || 'Family member'
      const place = row.locLabel ? decryptField(row.locLabel) : null
      const text = digestText(name, summary, place, threshold)

      const push = await sendUserPush(row.userId, {
        title: text.title,
        body: text.body,
        url: '/?tab=health',
        tag: 'aero-weekly-digest',
      })
      let delivered = push
      if (delivered === 0) {
        try {
          const { deliverToChannels } = await import('./messaging')
          const results = await deliverToChannels(text.title, text.body, await channelsForUser(row.userId))
          delivered = results.filter((r) => r.ok).length
        } catch { /* channels optional */ }
      }
      out.delivered += delivered
      if (delivered > 0) out.channelFallbacks += delivered
      out.details.push({ member: name, avgAqi: summary.avgAqi, delivered })

      await db.alertLog.create({
        data: {
          id: randomUUID(),
          userId: row.userId,
          memberId: row.id,
          aqi: summary.avgAqi,
          threshold: threshold ?? 0,
          kind: 'digest',
          sentAt: BigInt(now),
        },
      })
    }

    await db.setting.upsert({
      where: { key: 'digest:lastRun' },
      create: { key: 'digest:lastRun', value: week },
      update: { value: week },
    })
    out.ran = true
  } catch (err) {
    out.reason = err instanceof Error ? err.message : 'digest failed'
  }
  return out
}
