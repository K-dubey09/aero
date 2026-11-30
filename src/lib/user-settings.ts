/**
 * Agent control plane — per-user settings that decide WHO answers and WHAT
 * the agent may touch, shared by the web chat and the Telegram bot.
 *
 * Two knobs (both user-settable from either surface):
 *  - brainMode: 'auto'   → the on-device SLM answers (grounded in our live
 *                          AQI database via RAG, verified, zero remote AI
 *                          quota) with the deterministic NLP harness in front
 *              'nlp'     → ALWAYS the offline deterministic NLP engine —
 *                          zero quota, instant, still able to run tools
 *                          through the deterministic tool bridge
 *  Legacy 'gemini' values (v4.2/4.3 rows) are MIGRATED to 'auto' on load and
 *  rejected on write: since v4.4 the remote agent is not a user-selectable
 *  brain — it only serves when an operator disables the SLM via env.
 *  - toolsEnabled: when false the agent answers conversationally WITHOUT
 *                  touching tools (no live fetches, no settings writes) and
 *                  the NLP tool bridge stands down too. Plain settings
 *                  commands (/threshold, /alerts…) keep working — the switch
 *                  governs the agent, not the app.
 *
 * Storage: the DataCache KV table (`agent:settings:<kind>:<id>`), the same
 * durable store the agent memory uses — settings survive serverless cold
 * starts and redeploys on Turso. Guests get a working default set keyed by
 * their IP-derived id; persistence failures NEVER block an answer (the
 * engines read settings defensively and fall back to the defaults).
 */

import { db, ensureSchema } from './db'
import { readUserCache, writeUserCache } from './user-cache'
import type { AgentSubject } from './agent'

export type BrainMode = 'auto' | 'gemini' | 'nlp'

export interface AgentSettings {
  brainMode: BrainMode
  toolsEnabled: boolean
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = { brainMode: 'auto', toolsEnabled: true }

export const BRAIN_MODE_LABELS: Record<BrainMode, string> = {
  auto: 'Auto (on-device SLM + NLP harness)',
  gemini: 'Auto (legacy Gemini setting migrated)',
  nlp: 'NLP engine (offline, no quota)',
}

/* ------------------------------------------------------------ pure helpers */

const MODES: BrainMode[] = ['auto', 'gemini', 'nlp']

/**
 * Normalise any untrusted payload (API body, stored KV JSON, model tool call)
 * into a safe AgentSettings. Pure + exported for tests: unknown mode strings
 * fall back to 'auto', the retired 'gemini' mode migrates to 'auto', and the
 * tools switch coerces honestly.
 */
export function normalizeAgentSettings(raw: unknown): AgentSettings {
  const r = (raw ?? {}) as { brainMode?: unknown; toolsEnabled?: unknown }
  const mode = typeof r.brainMode === 'string' ? r.brainMode.trim().toLowerCase() : ''
  // 'gemini' was retired as a user-facing brain in v4.4 — stored rows migrate
  // to the on-device SLM instead of ever routing a reply to the remote agent
  const brainMode: BrainMode = mode === 'gemini' ? 'auto' : (MODES as string[]).includes(mode) ? (mode as BrainMode) : DEFAULT_AGENT_SETTINGS.brainMode
  let toolsEnabled = DEFAULT_AGENT_SETTINGS.toolsEnabled
  if (r.toolsEnabled === true || r.toolsEnabled === 'true' || r.toolsEnabled === 'on' || r.toolsEnabled === 1) toolsEnabled = true
  if (r.toolsEnabled === false || r.toolsEnabled === 'false' || r.toolsEnabled === 'off' || r.toolsEnabled === 0) toolsEnabled = false
  return { brainMode, toolsEnabled }
}

/** Settings only ever change through this validator — returns the accepted patch.
 *  Pure. A legacy 'gemini' request maps to 'auto' (the on-device SLM): no
 *  surface can steer replies back to the remote agent. */
export function validSettingsPatch(body: unknown): { brainMode?: BrainMode; toolsEnabled?: boolean } {
  const patch: { brainMode?: BrainMode; toolsEnabled?: boolean } = {}
  if (!body || typeof body !== 'object') return patch
  const b = body as { brainMode?: unknown; toolsEnabled?: unknown }
  if (b.brainMode !== undefined) {
    const mode = typeof b.brainMode === 'string' ? b.brainMode.trim().toLowerCase() : ''
    if ((MODES as string[]).includes(mode)) patch.brainMode = mode === 'gemini' ? 'auto' : (mode as BrainMode)
  }
  if (b.toolsEnabled !== undefined) {
    if (typeof b.toolsEnabled === 'boolean') patch.toolsEnabled = b.toolsEnabled
    else if (b.toolsEnabled === 'true' || b.toolsEnabled === 'on' || b.toolsEnabled === 1) patch.toolsEnabled = true
    else if (b.toolsEnabled === 'false' || b.toolsEnabled === 'off' || b.toolsEnabled === 0) patch.toolsEnabled = false
  }
  return patch
}

function settingsKey(subject: AgentSubject): string {
  return `agent:settings:${subject.kind}:${subject.id}`
}

/* ------------------------------------------------------------ persistence */

export interface LoadedSettings extends AgentSettings {
  /** false when the KV write/read failed — callers keep going with defaults */
  persisted: boolean
}

export async function loadAgentSettings(subject: AgentSubject): Promise<LoadedSettings> {
  // v4.9 user-cache: the shared Redis tier serves repeat reads (chat + bot
  // check settings on EVERY message); a miss or a dead Redis falls through
  // to the DB loader — the source of truth — and warms the cache again.
  try {
    const read = await readUserCache<AgentSettings>(
      subject.id,
      `agent-settings:${subject.kind}`,
      async () => {
        await ensureSchema()
        const row = await db.dataCache.findUnique({ where: { key: settingsKey(subject) } })
        if (!row) return DEFAULT_AGENT_SETTINGS
        return normalizeAgentSettings(JSON.parse(row.payload))
      },
    )
    // re-normalise whatever the cache returned: the validator is the only
    // path a settings object may travel, so a corrupted row can never leak
    return { ...normalizeAgentSettings(read.value), persisted: true }
  } catch {
    return { ...DEFAULT_AGENT_SETTINGS, persisted: false } // settings are an enhancement — never a blocker
  }
}

/**
 * Merge a validated patch into the stored settings. Returns the resulting
 * settings even when persistence fails (persisted:false) so both surfaces can
 * confirm the change honestly ("saved" vs "applied for this session only").
 */
export async function saveAgentSettings(subject: AgentSubject, patch: { brainMode?: BrainMode; toolsEnabled?: boolean }): Promise<LoadedSettings> {
  const current = await loadAgentSettings(subject)
  const next: AgentSettings = {
    brainMode: patch.brainMode ?? current.brainMode,
    toolsEnabled: patch.toolsEnabled ?? current.toolsEnabled,
  }
  try {
    await ensureSchema()
    await db.dataCache.upsert({
      where: { key: settingsKey(subject) },
      create: { key: settingsKey(subject), payload: JSON.stringify(next), updatedAt: new Date().toISOString() },
      update: { payload: JSON.stringify(next), updatedAt: new Date().toISOString() },
    })
    // user change → DB and Redis BOTH (the v4.9 user-data contract)
    await writeUserCache(subject.id, `agent-settings:${subject.kind}`, next)
    return { ...next, persisted: true }
  } catch {
    return { ...next, persisted: false }
  }
}

/** Human-readable one-liner used by /settings (Telegram) and the web panel. */
export function describeSettings(s: AgentSettings): string[] {
  return [
    `Brain mode: ${BRAIN_MODE_LABELS[s.brainMode]}`,
    s.toolsEnabled
      ? 'Agent tools: ON — live fetches + settings writes enabled'
      : 'Agent tools: OFF — conversation only, no live fetches or writes',
  ]
}
