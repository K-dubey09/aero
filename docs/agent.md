# AERO Agent — architecture (v4.11)

> v4.11 additions: every entry into the brain passes the guard rails in
> `src/lib/guardrails.ts` (input sanitisation → content sanitisation of stored
> text → owner-scoped retrieval → output scrubbing), and RAG retrieval is
> owner-aware — a signed-in asker's own `family-note` cluster (scope
> `user:<uid>`) is retrievable; guests and other accounts retrieve none.
> The worst an injected question can achieve is to influence the ATTACKER'S
> OWN reply. See ARCHITECTURE.md §2 for the full pipeline.

One agent, two mouths, and a control plane that lets every user decide how it
thinks and what it may touch. This document maps the moving parts.

```
                      ┌──────────────────────────────────────────────┐
   web chat (SSE) ───► │  /api/chat            /api/settings          │
   Telegram webhook ─► │  /api/telegram/webhook                       │
                      └───────────────┬──────────────────────────────┘
                                      │
                    ┌─────────────────▼──────────────────┐
                    │  CONTROL PLANE (user-settings.ts)  │
                    │  brainMode: auto | nlp             │
                    │  toolsEnabled: boolean             │
                    │  KV: agent:settings:<kind>:<id>    │  ← Turso, survives cold starts
                    └─────────────────┬──────────────────┘
                                      │
         ┌────────────────────────────┼─────────────────────────────┐
         ▼                            ▼                             ▼
┌──────────────────┐        ┌───────────────────┐         ┌────────────────────┐
│  AERO AGENT      │        │  AERO LITE (NLP)  │         │  COMMAND DECK      │
│  agent.ts        │◄──────►│  nlp-chat.ts      │         │  telegram-bot.ts   │
│  Gemini function │ bridge │  30+ intents,     │         │  /aqi /forecast    │
│  calling loop,   │        │  deterministic,   │         │  /alerts /threshold│
│  10 tools, 4 hops│        │  zero quota,      │         │  /location /digest │
│  bounded budget  │        │  agentic too      │         │  /settings /mode   │
│                  │        │                   │         │  /tools /reset     │
└────────┬─────────┘        └─────────┬─────────┘         └────────────────────┘
         └──────────────┬─────────────┘
                        ▼
   ┌─────────────────────────────────────────────────┐
   │  TOOL EXECUTORS (executeToolCall — shared)      │
   │  get_air_snapshot · compare_places              │
   │  family_profiles · my_alert_settings            │
   │  set_alert_threshold · set_alerts_enabled       │
   │  set_home_location · set_brain_mode             │
   │  set_tools_enabled · reset_memory               │
   │  (all wrap existing engines — zero new APIs)    │
   └─────────────────────────────────────────────────┘
                        │
   Turso: air cache · agent:mem:<kind>:<id> · agent:settings:<kind>:<id>
```

## The control plane (`src/lib/user-settings.ts`)

Two knobs per subject (web account/IP id, or Telegram chat), stored in the
DataCache KV table so they survive serverless recycles and redeploys:

- **brainMode** — `auto` (default): the ON-DEVICE SLM answers — the
  deterministic harness takes instant intents, the SLM composes everything
  open-ended (RAG-grounded, verified); `nlp`: always the offline engine (the
  SLM stands down). The retired `gemini` value migrates to `auto` on load and
  is rejected on write — no surface can steer a reply to a remote model.
- **toolsEnabled** — when false the agent runs WITHOUT tool declarations (pure
  conversation) and the NLP tool bridge stands down. App features (`/aqi`,
  `/threshold`, the bell menu) are unaffected.

Settings are read defensively on every turn: a database hiccup returns the
defaults instead of blocking the answer, and writes report
`persisted: false` honestly when they could not be saved.

Both surfaces read AND write the same rows: the web chat's settings row goes
through `GET/POST /api/settings` (origin-guarded), Telegram goes through
`/mode`, `/tools` and the plain-language bridge — the change is visible on the
other surface on the very next turn.

## The agent loop (`src/lib/agent.ts`)

`runAgentTurn()` = system prompt + CONTEXT block (the dashboard's live data) +
persisted history + the user turn → bounded function-calling loop (max 4 tool
rounds, max 6 calls, wall-clock budget, 8 s degrade guard) → final grounded
answer. Tool results are clamped/truncated before reaching the model. On
budget exhaustion an honest deterministic answer is composed from the last
snapshot ACTUALLY fetched — never a hallucinated one.

With `disableTools: true` (the user's tools switch) no tool declarations are
sent at all, and the context block tells the model to explain the limit and
how to re-enable instead of promising a fetch it cannot make.

## The NLP engine (`src/lib/nlp-chat.ts`) — agentic on zero quota

AERO Lite v2 is a dependency-free engine: language detection (EN / Hinglish /
Devanagari), weighted-keyword intent classification across 30+ intents
(aqi, masks, family, asthma, pregnancy, school, travel, purifiers,
ventilation, forecasts, comparisons, WHO guidelines, AQI scale, pollutant
chemistry, weather impact, pollution sources, alert settings introspection,
engine introspection, settings help, greetings, thanks, bye, off-topic…),
multi-turn inheritance for short follow-ups, and honest degraded answers that
never quote "AQI 0".

**The tool bridge** keeps agentic features alive when the AI layer is off:

1. `nlpToolPlan(text)` — conservative free-text → tool plan (threshold, alerts
   on/off, home, brain mode, tools switch, memory reset). Fires ONLY on
   unambiguous patterns; a limit ask without a number never guesses. Handles
   both word orders ("set my home to X" and "location X kar do") and places
   with digits ("Noida Sector 62").
2. `executeToolCall(subject, tool, args)` — the SAME executors the Gemini loop
   uses (exported from agent.ts).
3. `nlpToolConfirm(plan, result, lang, surface)` — confirmation composed from
   the REAL result: success with actual numbers, honest refusal with the
   tool's own error, or a "could not save" note when persistence failed.

The deterministic plan is pure and unit-pinned in
`tests/unit/nlp-tool-bridge.test.ts`; Telegram routing under every
mode × tools combination is pinned in `tests/unit/agent.test.ts`.

## The local tier (`src/lib/local-ai.ts` + `local-brain.ts` + `rag.ts`) — a ≤150 MB on-device brain

v4.3 adds a generative tier that needs NO provider key, NO GPU and NO repo
weight: two ONNX models downloaded from the HF CDN on first use and cached in
`/tmp` (never committed, never bundled):

- **SLM** — `onnx-community/SmolLM2-135M-Instruct-ONNX-MHA`, int8 (q8) ≈ 135 MB,
  CPU inference through onnxruntime-node. Warm TTFT ≈ 0.5-0.7 s, ~10 tok/s on
  a small vCPU; answers are capped (140 tokens) and deadline-interrupted.
- **Embedder** — `Xenova/bge-small-en-v1.5`, int8 ≈ 33 MB, 384-dim vectors,
  BGE s2p query prefix; retrieval runs cosine in JS over the app's own
  database (hundreds of rows — no vector service needed).

**When it answers (v4.4): EVERY open-ended turn on BOTH surfaces.** In
`auto` (the default) the deterministic harness answers instant intents and the
SLM composes the rest — a missing provider or quota cooldown no longer change
anything. The remote agent chain only serves when the operator sets
`AERO_LOCAL_SLM=off`.

**The pipeline** (`localBrainTurn`):
1. harness tool assist — a named place pulls a live snapshot through the SAME
   `get_air_snapshot` executor the Gemini agent uses;
2. RAG retrieval — top-k over our own store: past AI answers, fresh AQI
   summaries, and 8 seeded static knowledge chunks (CPCB scale, WHO 2021,
   masks, PM2.5, indoor tips, timing, ozone, sources);
3. SLM composition — the model REWRITES a verified skeleton (a measured
   few-shot contract: short system line + one demonstrated DRAFT→REWRITE turn
   pair, greedy decoding, NO repetition penalty — it penalised prompt tokens
   and derailed the pattern copy; a 135M model copies patterns, it does not
   reason);
4. verification gate — the generated text ships only if every 3+ digit number
   exists in the grounding text, ≥30% of its 4+ letter words are grounded, the
   AQI + category are repeated when the facts carry them, AND the advice
   direction of the skeleton survives (`adviceConsistent`: a "Very Poor" draft
   can never be rewritten into "outdoor plans look fine"). Answers are
   buffered, never streamed to the user before the gate;
5. skeleton floor — when the SLM is busy, unavailable or fails the gate, a
   deterministic composer built from the same facts answers. The tier cannot
   hallucinate past verification, and it never answers worse than the NLP
   engine.

**Triggered embeddings** (the embedder runs when DATA changes, not on idle
timers): every persisted AI answer (`ai-store.writeAiEntry`), every FRESH air
snapshot that lands in the backend DB (`data-store.put` → an AQI brief whose
body hash changes only when the numbers move), and a bounded scheduler-tick
drain (≤8 chunks per tick) that also re-embeds after an `EMBED_VERSION` bump
(embedder/dtype/framing change) and purges beyond 2 000 rows. Family
profiles are deliberately NEVER embedded — names and conditions stay
AES-256-GCM ciphertext; personalisation uses the live request context only.

Env switches: `AERO_LOCAL_SLM` (auto/on/off), `AERO_RAG` (on/off) and the
tuning knobs in `.env.example`. Ops probes: `npm run smoke:slm` (real
download + TTFT/tok-s measurement) and `scripts/rag-probe.mjs` (queue →
dedupe → embed → retrieve against a throwaway DB).

## Telegram (`src/lib/telegram-bot.ts`)

`replyForUpdate()` pipeline: dedupe → chat state → control-plane load →
commands (`/settings`, `/mode`, `/tools`, `/reset` added in v4.2) →
mode-aware routing (the legacy remote agent only when the operator disables
the SLM) → NLP tool bridge → fast pipeline: deterministic intents instantly,
then the on-device SLM for open-ended asks (14 s Telegram budget). Proactive
alerting (threshold breach, predictive crossing, Sunday digest) is unchanged
and stays outside the control plane.

## Web chat (`src/components/airq/chat-panel.tsx`)

The header's gear icon opens the control row: a 2-segment brain selector
(AERO Local / NLP with one-line hints) and the agent-tools switch — both
persisted through `/api/settings` and mirrored on Telegram immediately. The
engine chip shows what actually answered (Agent + model name, or AERO Lite
(NLP) + tool badge) and the tools executed during the turn; the SSE meta/done
events carry `engine` (`local-slm` or `nlp`), `mode`, `tools` and the tool
list so the chip corrects itself after the answer completes. Quick prompts
include agent-grade
asks (compare cities, crossing prediction, threshold write) so the agentic
features are discoverable in one tap.

## Testing

`npm test` covers 280 unit tests, including: settings normalisation and
validation; the NLP tool bridge (planner, confirmations, refusals, unsaved
notes); intent coverage for every v2 intent; `routeTelegram` under
auto/gemini/nlp × tools-on/off; the full Telegram command deck executed
through the real pipeline; and the agent's tool declarations (all three
control-plane tools present, mode enum exact).
