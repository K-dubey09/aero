/**
 * @module agent/tools
 * The agent's tool executors — read tools (live snapshot, place comparison,
 * family profiles, alert-settings view) and guarded write tools (threshold
 * clamp 30-480, alerts on/off for Telegram chats, home location via place
 * resolution, brain mode, tools switch, memory reset). executeToolCall is the
 * public name-based dispatch shared by the Gemini loop and the deterministic
 * NLP tool bridge. Tool results are clamped/truncated; failures come back as
 * structured results, never throws.
 */

import { db, ensureSchema } from '../db'
import type { GeminiFunctionCall } from '../gemini'
import { decryptField } from '../crypto'
import { saveAgentSettings, type BrainMode } from '../user-settings'
import { resolveAgentPlaceAsync, PLACE_MAX } from './place'
import { agentSnapshotFor, type AgentAirSnapshot } from './snapshot'
import { memoryKey } from './memory'
import { sanitizeContextText } from '../guardrails'
import type { AgentSubject } from './types'

const THRESHOLD_MIN = 30
const THRESHOLD_MAX = 480
/** Decrypted family profiles of the subject's account (empty for guests). */
async function familyProfilesFor(userId: string | null | undefined): Promise<unknown> {
  if (!userId) {
    return {
      note: 'No account linked — family profiles are private per account. The user can sign in on the web app and add members to unlock personalised guidance.',
      members: [],
    }
  }
  try {
    await ensureSchema()
    const rows = await db.familyMember.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } })
    const dec = (s: string | null): string => {
      if (!s) return ''
      try {
        return decryptField(s)
      } catch {
        return s // stored in plain text by an older version
      }
    }
    return {
      members: rows.map((r) => ({
        name: dec(r.name),
        ageGroup: r.ageGroup,
        conditions: dec(r.conditions) || 'none',
        outdoorHours: r.outdoorHours,
        location: r.locLabel ? dec(r.locLabel) : null,
        alertThreshold: r.alertThreshold ?? null,
      })),
    }
  } catch {
    return { members: [], error: 'profiles temporarily unreachable' }
  }
}

/** Current alert preferences for the subject (telegram chat row or account view). */
async function alertSettingsFor(subject: AgentSubject): Promise<unknown> {
  if (subject.kind === 'telegram' && subject.telegramChat) {
    const c = subject.telegramChat
    return {
      surface: 'telegram',
      alertsEnabled: c.alertsEnabled,
      threshold: c.threshold,
      homeLocation: c.locLabel,
    }
  }
  if (subject.userId) {
    try {
      await ensureSchema()
      const members = await db.familyMember.findMany({ where: { userId: subject.userId } })
      const thresholds = members.filter((m) => m.alertThreshold != null).map((m) => m.alertThreshold)
      const saved = await db.savedLocation.findMany({ where: { userId: subject.userId }, orderBy: { createdAt: 'desc' }, take: 3 })
      return {
        surface: 'web',
        memberThresholds: thresholds,
        savedPlaces: saved.map((s) => {
          try {
            return decryptField(s.label)
          } catch {
            return s.label
          }
        }),
        note: 'Web alerts are per family member and per device (browser push + Telegram fallback).',
      }
    } catch {
      return { error: 'settings temporarily unreachable' }
    }
  }
  return { note: 'Guest session — no saved settings yet. Sign in to keep alert preferences.' }
}

/* ------------------------------------------------------------ write tools */

function clampThreshold(n: unknown): number | null {
  const v = typeof n === 'number' ? n : typeof n === 'string' ? Number.parseFloat(n) : NaN
  if (!Number.isFinite(v)) return null
  return Math.min(THRESHOLD_MAX, Math.max(THRESHOLD_MIN, Math.round(v)))
}

async function toolSetAlertThreshold(subject: AgentSubject, aqi: unknown): Promise<Record<string, unknown>> {
  const threshold = clampThreshold(aqi)
  if (threshold == null) return { ok: false, error: 'threshold must be a number between 30 and 480 on the CPCB scale' }
  if (subject.kind === 'telegram' && subject.telegramChat) {
    await ensureSchema()
    await db.telegramChat.update({
      where: { chatId: subject.telegramChat.chatId },
      data: { threshold, updatedAt: new Date().toISOString() },
    })
    return { ok: true, surface: 'telegram', threshold, home: subject.telegramChat.locLabel }
  }
  if (subject.userId) {
    await ensureSchema()
    const withThreshold = await db.familyMember.updateMany({
      where: { userId: subject.userId, alertThreshold: { not: null } },
      data: { alertThreshold: threshold },
    })
    if (withThreshold.count === 0) {
      return {
        ok: false,
        error:
          'no family member has an alert threshold yet — on the web app open the family panel and set a per-member limit first; after that this tool can update all of them at once',
      }
    }
    return { ok: true, surface: 'web', threshold, membersUpdated: withThreshold.count }
  }
  return { ok: false, error: 'guest session — sign in to save alert settings' }
}

async function toolSetAlertsEnabled(subject: AgentSubject, enabled: unknown): Promise<Record<string, unknown>> {
  if (subject.kind !== 'telegram' || !subject.telegramChat) {
    return { ok: false, error: 'alerts on/off is a Telegram setting here — on the web, alerts are managed per device in the alerts panel' }
  }
  const on = enabled === true || enabled === 'true' || enabled === 'on' || enabled === 1
  await ensureSchema()
  await db.telegramChat.update({
    where: { chatId: subject.telegramChat.chatId },
    data: { alertsEnabled: on, updatedAt: new Date().toISOString() },
  })
  return { ok: true, alertsEnabled: on, threshold: subject.telegramChat.threshold, home: subject.telegramChat.locLabel }
}

async function toolSetHomeLocation(subject: AgentSubject, placeRaw: unknown): Promise<Record<string, unknown>> {
  const placeQuery = typeof placeRaw === 'string' ? placeRaw.trim().slice(0, PLACE_MAX) : ''
  if (!placeQuery) return { ok: false, error: 'place is required' }
  const place = await resolveAgentPlaceAsync(placeQuery)
  if (!place) return { ok: false, error: `could not find "${placeQuery}" — try a nearby city or landmark` }
  const label = `${place.label}${place.region ? `, ${place.region}` : ''}`
  if (subject.kind === 'telegram' && subject.telegramChat) {
    await ensureSchema()
    await db.telegramChat.update({
      where: { chatId: subject.telegramChat.chatId },
      data: { locLabel: label, locLat: place.lat, locLon: place.lon, updatedAt: new Date().toISOString() },
    })
    return { ok: true, surface: 'telegram', home: label }
  }
  if (subject.userId) {
    await ensureSchema()
    const { encryptField } = await import('../crypto')
    await db.savedLocation.create({
      data: { userId: subject.userId, label: encryptField(label), lat: place.lat, lon: place.lon, createdAt: new Date().toISOString() },
    })
    return { ok: true, surface: 'web', home: label, note: 'saved to the account places list' }
  }
  return { ok: false, error: 'guest session — sign in to save a home location' }
}

async function toolSetBrainMode(subject: AgentSubject, modeRaw: unknown): Promise<Record<string, unknown>> {
  const mode = typeof modeRaw === 'string' ? modeRaw.trim().toLowerCase() : ''
  if (mode !== 'auto' && mode !== 'gemini' && mode !== 'nlp') {
    return { ok: false, error: 'mode must be one of: auto, gemini, nlp' }
  }
  const saved = await saveAgentSettings(subject, { brainMode: mode as BrainMode })
  return { ok: true, mode, brainMode: mode, persisted: saved.persisted }
}

async function toolSetToolsEnabled(subject: AgentSubject, enabled: unknown): Promise<Record<string, unknown>> {
  const on = enabled === true || enabled === 'true' || enabled === 'on' || enabled === 1
  const off = enabled === false || enabled === 'false' || enabled === 'off' || enabled === 0
  if (!on && !off) return { ok: false, error: 'enabled must be true or false' }
  const saved = await saveAgentSettings(subject, { toolsEnabled: on })
  return { ok: true, toolsEnabled: on, persisted: saved.persisted }
}

async function toolResetMemory(subject: AgentSubject): Promise<Record<string, unknown>> {
  try {
    await ensureSchema()
    await db.dataCache.delete({ where: { key: memoryKey(subject) } })
    return { ok: true, forgotten: true }
  } catch {
    return { ok: true, forgotten: false, note: 'memory row was already absent or unreachable' }
  }
}

/* ------------------------------------------------------------ tool dispatch */

export async function executeTool(
  call: GeminiFunctionCall,
  subject: AgentSubject,
): Promise<{ result: unknown; snapshot?: AgentAirSnapshot }> {
  const args = call.args ?? {}
  try {
    switch (call.name) {
      case 'get_air_snapshot': {
        const q = typeof args.place === 'string' ? args.place.trim().slice(0, PLACE_MAX) : ''
        if (!q) return { result: { error: 'place is required' } }
        const place = await resolveAgentPlaceAsync(q)
        if (!place) return { result: { error: `could not find "${q}" — try a nearby city or landmark name` } }
        const snap = await agentSnapshotFor(place)
        if (!snap) return { result: { error: `air data for ${place.label} is not reachable right now` } }
        return { result: snap, snapshot: snap }
      }
      case 'compare_places': {
        const raw = Array.isArray(args.places) ? args.places : []
        const names = raw
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .slice(0, 4)
          .map((x) => x.trim().slice(0, PLACE_MAX))
        if (names.length < 2) return { result: { error: 'give 2-4 places to compare' } }
        const rows: Array<AgentAirSnapshot | { place: string; error: string }> = []
        for (const n of names) {
          const place = await resolveAgentPlaceAsync(n)
          if (!place) {
            rows.push({ place: n, error: 'place not found' })
            continue
          }
          const snap = await agentSnapshotFor(place)
          rows.push(
            snap ?? { place: n, error: 'air data unreachable' },
          )
        }
        return { result: { comparison: rows } }
      }
      case 'family_profiles':
        return { result: await familyProfilesFor(subject.userId) }
      case 'my_alert_settings':
        return { result: await alertSettingsFor(subject) }
      case 'set_alert_threshold':
        return { result: await toolSetAlertThreshold(subject, args.aqi) }
      case 'set_alerts_enabled':
        return { result: await toolSetAlertsEnabled(subject, args.enabled) }
      case 'set_home_location':
        return { result: await toolSetHomeLocation(subject, args.place) }
      case 'set_brain_mode':
        return { result: await toolSetBrainMode(subject, args.mode) }
      case 'set_tools_enabled':
        return { result: await toolSetToolsEnabled(subject, args.enabled) }
      case 'reset_memory':
        return { result: await toolResetMemory(subject) }
      default:
        return { result: { error: `unknown tool "${call.name}"` } }
    }
  } catch (err) {
    return { result: { error: err instanceof Error ? err.message : 'tool failed' } }
  }
}

/** Truncate a tool result so one runaway tool can never blow the context, and
 *  sanitise it (CONTENT GUARD): tool results enter the model conversation as
 *  function responses — a compromised upstream or a poisoned stored row must
 *  never be able to speak as the system through them. */
export function compactResult(result: unknown): string {
  const s = typeof result === 'string' ? result : JSON.stringify(result)
  return sanitizeContextText(s.length > 1400 ? `${s.slice(0, 1400)}… (truncated)` : s)
}

/**
 * Public tool dispatch — the SAME executors the Gemini loop uses, callable by
 * name. This is the bridge that lets the deterministic NLP layer (nlpToolPlan)
 * run real agent tools with zero AI quota: threshold writes, alert toggles,
 * home changes, brain-mode switches, memory resets. Never throws — failures
 * come back as structured results the caller renders honestly.
 */
export async function executeToolCall(
  subject: AgentSubject,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ result: unknown; snapshot?: AgentAirSnapshot }> {
  return executeTool({ name, args }, subject)
}

/**
 * Read-only view of the subject's alert preferences — exported for the NLP
 * engine's alerts_status answers ("are my alerts on?") on both surfaces.
 */
export function readAlertSettings(subject: AgentSubject): Promise<unknown> {
  return alertSettingsFor(subject)
}
