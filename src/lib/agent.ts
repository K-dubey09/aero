/**
 * AERO Agent — the tool-using brain shared by the web chat and the Telegram bot.
 *
 * The model decides which tools to call (fetch any Indian location's live CPCB
 * snapshot, compare places, read family profiles, change alert settings), the
 * loop executes them against the SAME engines the dashboard uses, and the model
 * composes the final grounded answer. One brain, two mouths — the identical
 * loop serves /api/chat (web) and the Telegram webhook's free-text path.
 *
 * Design rules (inherited from the AI core):
 *  - Tools wrap EXISTING engines (air-data-core, data-store, db) — zero new
 *    upstream APIs, zero new env vars.
 *  - Every tool result is clamped and truncated before it reaches the model.
 *  - Write tools are guarded: threshold clamped to 30-480, locations must
 *    resolve, guests get honest refusals instead of silent no-ops.
 *  - The loop is bounded (max tool rounds + max tool calls) so a confused
 *    model can never burn quota unbounded; on exhaustion an honest
 *    deterministic answer is composed from the data already fetched.
 *  - OpenAI-compatible providers cannot do function calling — aiAgentTurn
 *    degrades them to a context-only answer (never an error).
 *  - Conversation memory is persisted per subject in the DataCache KV table
 *    (survives cold starts on Turso).
 *
 * This file is the PUBLIC FACADE: implementation lives in src/lib/agent/*
 * (types, prompt, place, snapshot, tools, routing, memory, loop). It holds
 * re-exports only, so every existing import — app code and tests — keeps
 * working unchanged. Key inputs: AgentSubject, user text, live data via the
 * data store. Key outputs: grounded replies, tool results, persisted memory.
 * Failure modes: tool failures come back as structured results; the loop
 * degrades to a deterministic answer on budget exhaustion and only propagates
 * provider-level failures to the surface's NLP fallback.
 */

export type { AgentSubject, AgentTurn } from './agent/types'
export { AGENT_SYSTEM_PROMPT, AGENT_TOOLS } from './agent/prompt'
export { resolveAgentPlace, resolveAgentPlaceAsync, placeMentionCount } from './agent/place'
export type { AgentAirSnapshot } from './agent/snapshot'
export { hourlyFallbackNow, shiftLocalHour } from './agent/snapshot'
export { executeToolCall, readAlertSettings } from './agent/tools'
export { routeTelegram, mentionsOtherLocation } from './agent/routing'
export { trimMemory, loadAgentMemory, saveAgentMemory } from './agent/memory'
export { runAgentTurn } from './agent/loop'
export type { AgentTurnResult, RunAgentOpts } from './agent/loop'
