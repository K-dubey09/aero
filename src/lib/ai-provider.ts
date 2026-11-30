/**
 * Portable AI layer for AeroGuard — public facade.
 *
 * Resolution order for text generation (first configured provider wins):
 *   1. AI_PROVIDER=gemini|openai — explicit override
 *   2. GEMINI_API_KEY (the only Gemini credential name — v4.11 canonicalisation)
 *      — native Google Gemini Generative Language API. The best Flash model
 *      available on the key is negotiated automatically at runtime
 *      (ListModels, ranked, cached, sticky winner) — a fresh key works with
 *      zero configuration and new model releases need no code change.
 *      GEMINI_MODEL pins a model explicitly.
 *   3. AI_API_KEY / OPENAI_API_KEY — any OpenAI-compatible endpoint
 *      (OpenAI, Groq, OpenRouter, Together, DeepSeek, Ollama, Azure v1…)
 *   4. throws — callers fall back to their deterministic templates
 *
 * Streaming: aiChatStream() yields word-level deltas for chat on both
 * providers; aiAgentTurn() serves the agent loop with native function calling
 * on Gemini and graceful context-only degradation elsewhere; aiTranscribe()
 * covers voice input. API keys are only ever sent as request headers — never
 * logged, never echoed in errors.
 *
 * This file is the PUBLIC FACADE: implementation lives in src/lib/ai/*
 * (provider-config, gemini-errors, gemini-engine, gemini-stream,
 * openai-compat, api, asr). Re-exports only, so every existing import — app
 * code and tests — keeps working unchanged. Failure modes: per-model
 * failures walk the candidate chain; fatal configuration failures are
 * sticky-cached and surface a remediation message; "no provider" throws so
 * callers use their deterministic fallbacks.
 */

export type { AiMessage } from './gemini'
export type { ProviderKind, ProviderInfo } from './ai/provider-config'
export { aiProviderInfo } from './ai/provider-config'
export { GeminiFatalError } from './ai/gemini-errors'
export { fatalMessage } from './ai/gemini-errors'
export { resolvedGeminiModel, __resetGeminiState } from './ai/gemini-engine'
export { smoothChunks } from './ai/gemini-stream'
export type { AiTextOpts, AiAgentTurnResult } from './ai/api'
export { aiAgentTurn, aiChatText, aiChatStream } from './ai/api'
export { aiTranscribe } from './ai/asr'
