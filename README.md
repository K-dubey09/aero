<div align="center">

# AeroGuard AI

### India's Air Quality Command Center — with AERO, an AI air copilot in your pocket and on Telegram

Ground-station CPCB AQI for any locality · CAMS hourly forecast · AERO agentic copilot ·
AI briefings & insights · family health shield · predictive Telegram alerts · PWA

[Live app](https://h2-s-air-mitra-2026.vercel.app/) · [Demo video](https://github.com/K-dubey09/aero/releases/download/v4.2.0/aeroguard-demo.mp4) · [Project report (PDF)](https://github.com/K-dubey09/aero/releases/download/v4.2.0/AeroGuard-Project-Report.pdf) · [Setup guide](docs/deployment.md)

[![CI](https://github.com/K-dubey09/aero/actions/workflows/ci.yml/badge.svg)](https://github.com/K-dubey09/aero/actions/workflows/ci.yml)
![Next.js 16](https://img.shields.io/badge/Next.js-16-black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)
![Tests](https://img.shields.io/badge/unit%20tests-315%20%2B%20E2E-brightgreen)
![Prisma + Turso](https://img.shields.io/badge/Prisma-Turso%20libSQL-green)

</div>

---

![AeroGuard dashboard](docs/screenshots/dashboard-desktop.png)

AeroGuard is a mission-control dashboard for urban air quality, built for the
*Urban Air Quality Assistant* challenge (H2S Air Mitra 2026). It reads **real
CPCB ground monitors** for the headline index, keeps the official **CPCB
National AQI (0–500)** scale everywhere, explains the air in plain English,
Hindi and Hinglish, protects sensitive family members one by one, and warns
you on Telegram **before** the air crosses your personal limit.

## The challenge, the vertical and the approach

**Chosen vertical: [Challenge 6] Urban Air Quality Assistant.** The persona
AERO serves is a city family — parents, kids, asthma patients, outdoor
commuters — who need one honest answer to three questions: *how bad is the
air right now, what should my family do about it, and when will it get
worse?*

- **A smart, dynamic assistant.** AERO is a tool-using agent, not a wrapper:
  it calls its own executors (`get_air_snapshot`, `compare_places`,
  `family_profiles`, guarded settings writes) within bounded hops, keeps
  persistent per-user memory, and answers in English, Hindi and Hinglish.
- **Logical decision making based on user context.** Answers are composed
  from who you are (age, conditions, outdoor hours), where you are
  (neighbourhood-level geocoding, GPS → locality), what the air is doing
  (live CPCB + CAMS forecast) and what you asked — the same brain serves the
  web chat and Telegram with settings synced across both.
- **Practical, real-world usability.** Works with zero configuration
  (keyless CPCB feed, keyless on-device AI), degrades honestly instead of
  erroring, predicts crossings ~2 hours ahead on Telegram, and installs as a
  PWA that fits any phone screen.
- **Clean and maintainable code.** Zero-warning lint with `any`/dead code
  banned, typecheck and dependency audit as blocking gates, 315 unit tests +
  a 46-check E2E harness, documented modularity contract
  ([`CONTRIBUTING.md`](CONTRIBUTING.md)) and the full process in
  [`PROCESS.md`](PROCESS.md).

### How the evaluation criteria map onto the project

| Criterion | Where it lives |
|---|---|
| **Code Quality** — structure, readability, maintainability | One job per module (`src/lib` engines, `src/components/airq` UI, `src/app/api` routes); the 700-line health view is split into focused child components; zero-warning ESLint bans `any`, non-null assertions and unused code; `tsc --noEmit` is a gate; architecture documented in the README + [`docs/agent.md`](docs/agent.md) + [`CONTRIBUTING.md`](CONTRIBUTING.md) |
| **Security** — safe and responsible implementation | AES-256-GCM field encryption, scrypt passwords, signed sessions; same-origin + rate limits on AI endpoints; secret-token-validated Telegram webhook; `Bearer`-gated cron; security headers everywhere; no secrets or weights in the repo — see [`SECURITY.md`](SECURITY.md) |
| **Efficiency** — optimal use of resources | In-process 135M SLM (no second server); event-triggered RAG embeddings with body-hash dedupe; DB-mediated serving so users never wait on upstreams; single-flight caches; bounded tool hops and wall-clock budgets; repo < 10 MB with runtime-downloaded weights |
| **Testing** — validation of functionality | 315 unit tests (CPCB engine + windows, agent loop, brain routing, grounding gates, RAG core, scheduler, quota, crypto, WCAG contrast) + 46-check E2E harness + CI matrix on Node 22 and 24 |
| **Accessibility** — inclusive and usable design | Skip-to-content link, `role="log" aria-live` chat transcript, labelled dialogs, `aria-pressed` toggles, global `:focus-visible` indicator, `prefers-reduced-motion` honoured in CSS **and** framer-motion, English/Hindi/Hinglish input as first-class — and a unit test that converts the theme tokens through the CSS Color 4 pipeline and asserts **WCAG AA (≥ 4.5:1) for every rendered text pair** in both light and dark themes |
| **Problem Statement Alignment** — relevance to the stated problem | Built around the urban-air persona end to end: station-first CPCB accuracy, family health shield, personal alert thresholds, predictive Telegram warnings, activity guidance, multilingual chat — every feature above traces to an air-quality need, not to generic AI demo |

## What's new in v4.6 — security fail-closed, honest data, verified everywhere

This release closes every P0/P1 finding from three independent audits — with no
compromises on our own gates:

- **Authentication fails closed.** Production refuses to authenticate while
  `AUTH_SECRET` is unset (a well-known fallback could otherwise forge sessions
  and decrypt fields). The Telegram webhook answers **503** when its expected
  secret cannot be resolved — a database outage can never switch authentication
  off. Cron endpoints close without `CRON_SECRET` in production and accept the
  secret only through the `Authorization` header (the `?key=` escape is
  dev/test-only; secrets in URLs leak into logs).
- **Zero-downtime encryption-key rotation.** Ciphertext stays `v1`-versioned;
  `ENCRYPTION_KEY_CURRENT` + `ENCRYPTION_KEY_PREVIOUS` decrypt across a
  rotation while login lookups keep deriving from the master secret, so no
  account ever loses access. An idempotent, verified, backed-up migration
  (`scripts/encrypt-legacy-fields.mjs`) encrypts legacy plaintext rows.
- **Missing data can never look like clean air.** `computeAqi({})` now returns
  **null** — an empty/partial/stale reading set renders an explicit grey
  "No Data" state (gauge, compare grid, daily rows), never AQI 0/"Good", and
  alerts/forecasts/briefings skip it. Partial sub-index coverage and readings
  older than 90 minutes are announced in the UI (`dataStatus` telemetry).
- **Distributed rate limiting + session revocation.** Auth brute-force budgets
  are enforced through a shared Turso fixed-window tier (atomic
  `INSERT … ON CONFLICT … RETURNING`) shared across every serverless instance;
  session tokens carry `sessionVersion`, so a password change instantly
  invalidates every issued token. Password changing is now a first-class
  endpoint.
- **Thundering-herd fix.** Cold-cache fetches are single-flight — 25
  simultaneous first-visits produce exactly ONE upstream fetch (the load smoke
  went from 13 random 5xx to **zero**, with p99 3.6 s → 0.97 s).
- **Cold-serverless SLM guard.** If the model can't load within 4.5 s, the
  deterministic grounded answer ships immediately while the load continues in
  the background. Containers bake the weights in (`Dockerfile` pre-fetch +
  `TRANSFORMERS_OFFLINE=1`) for a true zero-cold-start tier.
- **CI proves the real AI path.** A REAL on-device SLM inference runs as a
  blocking job (the audits' biggest gap), plus the agent-loop harness, a
  25-user zero-5xx load smoke, axe-core WCAG audits (light/dark ×
  mobile/desktop — zero critical/serious), a c8 coverage floor, and gitleaks
  secret scanning over the whole history.
- **Keyboard + typography a11y.** Skip-link/first-tab-stop, dialog focus +
  Escape restore are asserted; chart cells and icon-only buttons got real
  accessible names; every chart has a screen-reader data table; Devanagari
  text renders with matra-safe line height.

## What's new in v4.5.2 — measured production evidence + single-source version

- **Production performance, measured and published.** 30 real end-to-end
  requests per endpoint against the live deployment — cold/warm p50/p95 for
  `/health` and `/api/chat` now live in the README (see
  [Production performance](#production-performance--measured-on-the-live-deployment)),
  reproducible with the new `scripts/bench-prod.mjs`. All 30 chat answers came
  from the on-device SLM, zero failures.
- **Deployment trade-offs documented where reviewers look.** A new
  [Deployment](#deployment--two-shipped-targets-one-artifact) section lays out
  Vercel serverless vs the shipped Render/Docker persistent-container targets
  (`Dockerfile`, `render.yaml`) — zero cold-start SLM vs scale-to-zero — and
  when to choose each; `render.yaml`'s SQLite path was corrected to resolve
  inside the repo.
- **One version, one source.** `/health` and the API index now read the app
  version from `package.json` (`src/lib/app-version.ts`); the hardcoded
  copies had drifted (4.5.0 / 3.4.0). This class of duplication cannot
  happen again.

## What's new in v4.5 — the quality system (strict gates, modular code, verified SLM delivery)

A full quality overhaul with **zero compromise**, verified end to end:

- **Strict lint is now a hard gate.** The config had every meaningful rule off;
  it now enforces zero `any`, zero non-null assertions in `src/`, zero unused
  vars, hook-correctness as errors — and CI runs it with `--max-warnings 0`.
  Result: **0 errors, 0 warnings** across the codebase.
- **Typecheck is a gate, not a hope.** `ignoreBuildErrors` removed; `tsc --noEmit`
  added to CI. Fixing it surfaced and repaired a real v4.4 bug (the `local-slm`
  engine chip could never render — the SSE mapping dropped the value).
- **Dead code removed at scale:** 42 unused dependencies and 32 unused UI
  components deleted (`sidebar` 726 lines, `calendar`, `carousel`, `form`, …);
  `src/components/ui/` now contains only what the app truly renders.
- **Modularity:** the 707-line health view is split into
  `health-view.tsx` + `health-member-dialog.tsx`; hierarchy documented in
  [`CONTRIBUTING.md`](CONTRIBUTING.md) — the contract every change must clear.
- **Dependencies current:** lucide-react 1.x, framer-motion 14, recharts 3,
  transformers.js 4 (smoke-verified), Prisma pinned to the vulnerability-free
  6.12 line, `prisma` CLI moved to devDependencies — **0 npm audit
  vulnerabilities** (prod and full).
- **CI hardened:** three blocking jobs (lint 0/0 + typecheck + audit; unit
  tests on Node 22 AND 24; production build + both E2E harnesses). The old
  `continue-on-error` lint step is gone.
- **The SLM verified INSIDE the server.** The standalone/Vercel bundle could
  silently lose the SLM tier (Turbopack deletes its staged external packages;
  output tracing dropped `onnxruntime-common`'s CJS half and the napi-v6
  native libs). The build now materialises everything it needs — proven by
  booting the standalone server: `slmLoaded: true`, real `engine: local-slm`
  replies, deterministic fallback intact. Single server, no side services.
- **Security headers** on every route (clickjacking, sniffing, referrer,
  permissions policy — voice/geo stay `(self)`).
- **UI & accessibility polish:** smart prompt chips that adapt to your live
  location, current AQI band and real family-member names; skip-to-content
  link; live-region chat log; a global high-contrast `:focus-visible`
  indicator; `prefers-reduced-motion` honoured in CSS **and** through
  framer-motion (`MotionConfig reducedMotion="user"`); the theme re-tuned so
  **every rendered text pair clears WCAG AA (≥ 4.5:1)** in light and dark
  modes — locked in by a unit test that computes the real contrast ratios.
- **Testing:** 315 unit tests (was 299) + both E2E harnesses green — including
  the agent-loop harness, now zombie-server-proof with port pre-flight and
  abort-signal timeouts.
- **One ground-truth source.** The optional WAQI (aqicn.org) fallback feed
  was removed entirely; the headline AQI comes from the official data.gov.in
  CPCB publication or — clearly labelled — the CPCB-indexed CAMS model
  estimate. Fewer moving parts, no third-party aggregator in the loop.

## What's new in v4.4 — the on-device SLM is THE answering brain (Gemini retired from the reply path)

Every conversational reply on **web chat and Telegram** is now composed by the
≤150 MB on-device SLM tier — no remote AI is called on any user-facing path:

- **SLM-first routing.** `auto` (the default and only recommended mode) answers
  like this: the deterministic harness builds the verified text (tool writes,
  30+ data/knowledge intents from the live AQI database), and the on-device
  SLM composes the final reply from it — open-ended questions go straight to
  the tier's RAG knowledge path. Every SLM output is released ONLY after the
  grounding gate passes; anything unverifiable ships the deterministic text
  instead, so the reply is always ours and always grounded. The legacy
  Gemini agent is no longer reachable from any brain mode; stored `gemini`
  settings migrate to `auto`, and the remote chain only serves an operator
  who explicitly sets `AERO_LOCAL_SLM=off`.
- **Measured few-shot prompting.** A 135M model copies patterns, it does not
  follow instructions — so the prompt is two demonstrated DRAFT→REWRITE turn
  pairs (a data-rich and an advice-only shape) over the verified skeleton plus
  an explicit MUST INCLUDE slot list (AQI · category · window): slot-filling is
  what a 135M model can do reliably, free paraphrase is not. Greedy decoding,
  NO repetition penalty (it penalised prompt tokens and derailed the pattern).
  Prompt debris and hint echoes are stripped before verification.
  Warm TTFT ≈ 0.5-0.8 s, ~6-11 tok/s on one vCPU.
- **A new safety clause — advice consistency.** The grounding gate gained
  `adviceConsistent`: a rewrite may only ship when the advice DIRECTION of the
  skeleton survives (a "Very Poor" draft can never become "outdoor plans look
  fine", and vice versa). Numbers, category and advice are all verified before
  release; anything unverifiable falls to the deterministic composer.
- **Diagnostics.** `/health` and `/api/ai-status` now expose the local tier
  state (model id, loaded, queue depth) so the on-device brain is observable
  in production.

## What's new in v4.3 — AERO Local: a ≤150 MB on-device brain (SLM + RAG, zero quota)

Two ONNX models are downloaded at runtime from the HF CDN (never committed,
never bundled — the repo stays small) and give AERO a fully offline generative
tier on both web chat and Telegram:

- **The SLM** — SmolLM2-135M-Instruct, int8 ONNX (~135 MB), CPU inference.
  It composes the final reply for open-ended questions: the deterministic
  engine answers instantly when an intent matches, and the SLM rewrites the
  verified skeleton into natural language otherwise. Warm
  time-to-first-visible-answer ≈ 0.5-0.8 s, ~6-11 tok/s.
- **RAG over our own database** — a retrieval-tuned BGE-small embedder
  (~33 MB) indexes past AI answers, fresh AQI summaries and 8 seeded CPCB/WHO
  knowledge chunks. Embeddings run ONLY when data changes (new answers,
  moved AQI numbers — a body-hash dedupe keeps unchanged data at zero cost),
  drained off the hot path by the scheduler tick.
- **Verification before release** — a 135M model cannot be trusted raw, so
  every generated answer must survive a grounding gate (no invented numbers,
  ≥30% wording overlap with our own data, AQI + category echoed when the
  facts carry them, advice direction preserved) and is released only after
  verification. When the gate fails, a deterministic skeleton built from the
  same facts answers instead — the tier cannot hallucinate its way past the
  checks, and it never answers worse than the NLP engine.
- **Still agentic** — the tier reuses the SAME harness: a named place pulls a
  live snapshot through the agent's own `get_air_snapshot` executor, and
  settings writes stay on the deterministic tool bridge.

`AERO_LOCAL_SLM=auto|on|off` and `AERO_RAG=on|off` (plus tuning knobs) are in
[`.env.example`](.env.example); the full design is in [`docs/agent.md`](docs/agent.md).

### Choose your brain (web chat settings row ⇄ `/mode` on Telegram)

Every user picks how AERO answers — the choice is stored per chat/account in
Turso (`src/lib/user-settings.ts`) and **syncs across both surfaces**:

| Mode | What happens | Where to set it |
|---|---|---|
| **auto** (default) | The on-device SLM answers, grounded in our live AQI database via RAG — zero remote quota; deterministic intents stay instant | gear icon in the chat panel · `/mode auto` |
| **nlp** | ALWAYS the deterministic NLP engine — zero quota, instant, still runs agent tools; the SLM stands down | gear icon · `/mode nlp` |

The retired `gemini` mode is accepted for compatibility and stored as `auto`
(it can no longer steer any reply to a remote model).

## How the numbers stay accurate

1. **Ground truth first.** The headline AQI comes from CPCB's own CAAQMS
   publication on data.gov.in — the same monitors that feed Sameer-style
   dashboards — cached 15 minutes and served from the app's own database. No
   signup is needed (data.gov.in's documented public sample key works; register
   your own free `DATA_GOV_IN_API_KEY` for higher limits). No third-party
   aggregator sits in the loop: one official source, one labelled model
   fallback.
2. **Official windows on the model path.** Where no monitor covers your exact
   point, the CAMS model estimate (Open-Meteo) goes through CPCB averaging
   windows — 24-hour means for PM2.5/PM10/NO₂/SO₂/NH₃, 8-hour means for CO/O₃,
   with the official minimum-data rules — so the index tracks a station
   bulletin instead of swinging with every hourly model output. The API
   discloses exactly which windows were used (`aqiBasis`).
3. **The scale never breaks.** All concentrations run through the same CPCB
   breakpoint engine, hard-capped at 500; extrapolations beyond the scale are
   flagged, not multiplied.
4. **Neighbourhood-level places.** Multi-token relevance scoring plus an OSM
   Nominatim locality search resolves "Raj Nagar Extension, Ghaziabad" to the
   right place — a city-only geocoder sends that query to Rajkot. GPS points
   are reverse-geocoded to the actual locality name.
5. **Everything is transparent.** The response states its source (`cpcb-ground`
   or `model`), window coverage, and a plain-language cross-check against the
   scale differences you see on weather apps.

The full methodology, verified case studies and known limits:
[`docs/accuracy.md`](docs/accuracy.md).

## AERO is now an agent — with a control plane

The chat used to see ONE pre-baked data block and refuse everything else.
Now a single tool-using brain (`src/lib/agent.ts`) serves **both** the web
chat and the Telegram bot — one loop, two mouths:

- **Tools the model calls itself** (Gemini function calling, max 4 bounded hops,
  wall-clock budget, clamped arguments):
  `get_air_snapshot` (live CPCB data for ANY Indian place — locality, landmark,
  vernacular alias), `compare_places` (2–4 at once), `family_profiles`,
  `my_alert_settings`, the guarded writes `set_alert_threshold`,
  `set_alerts_enabled`, `set_home_location`, and the control-plane writes
  `set_brain_mode`, `set_tools_enabled`, `reset_memory`.
- **Real actions from chat**: "set my alert limit to 150" actually writes the
  setting (Telegram chat prefs or the account's per-member thresholds), then
  confirms with the real numbers. Guests get honest refusals, never silent no-ops.
- **Persistent memory**: the last 8 turns per user/chat live in the Turso KV
  store — follow-ups survive cold starts and redeploys (the old in-process
  history silently forgot everything on a serverless recycle). `/reset` clears
  it on demand.
- **Hybrid Telegram routing (v4.4)**: simple asks ("aqi", "mask?", "hi") stay
  on the deterministic fast-path in <200 ms with zero quota; everything
  open-ended goes to the on-device SLM tier (RAG-grounded, verified). The
  legacy remote agent only serves when the operator sets `AERO_LOCAL_SLM=off`
  — the bot degrades, never dies.
- **Zero new APIs**: every tool wraps the engines the dashboard already uses
  (`air-data-core`, `data-store`, Prisma). OpenAI-compatible providers without
  function-calling degrade gracefully to context-only answers — and serve
  only in the operator-off configuration (`AERO_LOCAL_SLM=off`); user-facing
  replies always come from the on-device tier.

A second switch, **agent tools** (`/tools on|off`), locks AERO to pure
conversation (no live fetches, no writes) without touching app features like
`/threshold` or the bell menu.

### The NLP engine is agentic too

AERO Lite v2 (`src/lib/nlp-chat.ts`) is a 30+-intent deterministic engine —
and it runs REAL agent tools with zero AI quota through a conservative
free-text → tool planner (`nlpToolPlan`): "set my alert limit to 150",
"alerts off", "nlp mode karo", "tools off", "reset our chat" all execute
through the same executors the Gemini loop uses, confirming from the actual
tool result. Intents cover AQI, masks, family, asthma, pregnancy, school days,
weather effects, pollution sources, WHO guidelines, the AQI scale, pollutant
chemistry, alert settings introspection, engine introspection and more — in
English and Hinglish.

### Telegram command deck

`/aqi [place]` · `/forecast [place]` · `/alerts on\|off` · `/threshold <n>` ·
`/location <place>` · `/digest` · **`/settings`** (full status card) ·
**`/mode auto\|nlp`** · **`/tools on\|off`** · **`/reset`** · `/help` —
plus plain language for everything ("compare Delhi and Mumbai", "bacche bahar
khel sakte hain?").

Ask it: "compare Delhi and Mumbai", "will AQI cross 300 tonight in Ghaziabad?",
"set my alert limit to 150", "bacche bahar khel sakte hain?" — English, Hindi
and Hinglish all work.

## Highlights

| | |
|---|---|
| **Station-first CPCB AQI** | Ground monitors override the model grid; the 0–500 scale is never exceeded |
| **AERO on Telegram** | Full assistant in English, Hindi and Hinglish — /start, /settings, /mode, /tools, honest errors, never fake data |
| **AERO is an agent** | The same copilot calls real tools: fetches ANY Indian place's live data, compares cities, reads family profiles, and applies settings changes — then answers grounded in what it fetched |
| **Agent control plane** | Pick the brain per chat/account: Auto (on-device SLM, recommended) or NLP (deterministic); toggle tool access; `/reset` memory — synced web ⇄ Telegram |
| **Agentic NLP fallback** | The offline engine answers 30+ intents instantly and executes real settings writes with zero quota |
| **AERO Local (≤150 MB brain)** | On-device SmolLM2 + BGE-RAG: grounded generative answers with zero AI quota, verified before release, runtime-downloaded models — the repo ships no weights |
| **Predictive alerts** | Hourly scheduler watches your home, warns ~2 hours before a predicted crossing, and sends a Sunday weekly report |
| **Bidirectional sync** | Connect the chat from the web app (bell icon → Telegram assistant); alert settings edit from either side |
| **AI briefings & insights** | Deterministic grounded composers with SLM polish, cached and quota-free — no remote key required |
| **Family health shield** | Per-member risk from age, conditions and outdoor hours; exposure in cigarette-equivalents |
| **DB-mediated serving** | Air data is stored in Turso and served from there — users never wait on upstream APIs |
| **Voice assistant** | Speech-to-text through the same AI layer |
| **Privacy** | Names, conditions, emails and channels are AES-256-GCM encrypted at rest |
| **PWA** | Installable, phone-perfect (0 px horizontal overflow at 390 px), push alerts via Web Push |

## Screenshots

| Dashboard | Forecast |
|---|---|
| ![Dashboard](docs/screenshots/dashboard-desktop.png) | ![Forecast](docs/screenshots/forecast.png) |

| Compare | Insights |
|---|---|
| ![Compare](docs/screenshots/compare.png) | ![Insights](docs/screenshots/insights.png) |

| Health (family shield) | AERO on Telegram |
|---|---|
| ![Health](docs/screenshots/health.png) | ![Telegram bot](docs/screenshots/telegram-bot.png) |

| AERO agent settings (desktop) | AERO agent settings (mobile) |
|---|---|
| ![Agent settings](docs/screenshots/chat-agent-settings.png) | ![Agent settings mobile](docs/screenshots/chat-agent-settings-mobile.png) |

| Mobile — fits any screen, no zoom | |
|---|---|
| ![Mobile](docs/screenshots/dashboard-mobile.png) | |

**Demo video:** [aeroguard-demo.mp4 (release asset)](https://github.com/K-dubey09/aero/releases/download/v4.2.0/aeroguard-demo.mp4) —
dashboard → forecast → compare → insights → health walkthrough.
The Telegram conversation shown above is the bot's real, tested output.

## Architecture

```
Next.js 16 (App Router, single deployment — UI + API + scheduler)
├─ Dashboard (5 tabs)             ← RSC + React Query; fits any phone screen
├─ /api/air-quality · /compare · /geocode
│                                 ← station-first CPCB pipeline + analytics
├─ /api/chat (SSE) · /ai-insights · /briefing · /asr · /settings
│                                 ← AI surface: origin-guarded, rate-limited, cached
│                                 ← /settings = the brain-mode + tools control plane
├─ /api/telegram/webhook          ← AERO bot (EN / हिन्दी / Hinglish NLP + agent)
├─ /api/cron/tick (+ prefetch, refresh-aqi, weekly-digest)
│                                 ← secret-gated scheduler: refresh, alerts, digest
├─ /health                        ← liveness: DB target, IST clock, AI provider
├─ src/lib: cpcb.ts · cpcb-server.ts · air-data-core.ts · aqi.ts
│            agent.ts (tool loop) · nlp-chat.ts (30+ intents + tool bridge)
│            local-ai.ts + local-brain.ts (on-device SLM, verified) · rag.ts (triggered embeddings)
│            user-settings.ts (brain mode + tools KV) · telegram-bot.ts · scheduler.ts
│            kv-cache.ts · data-store.ts · messaging.ts · push-client.ts
└─ Prisma + @prisma/adapter-libsql ← hosted Turso (libSQL), Mumbai
```

Data flow: **CPCB feed + Open-Meteo CAMS → CPCB engine → Turso-backed cache →
API → UI/bot**. The scheduler refreshes stored data every 12 minutes
(staggered, single-flight) so page loads never wait on upstreams.

## Production performance — measured on the live deployment

Latency was measured end-to-end against **`https://h2-s-air-mitra-2026.vercel.app`**
itself (30 sequential requests per endpoint on 29 Nov 2026, node-fetch,
same-origin, the app's own rate limits respected — never bypassed). The full
methodology, raw samples and percentile maths are reproducible from this
repository with one command:

```bash
node scripts/bench-prod.mjs --phase health --health 30   # /health, one cold + 29 warm
node scripts/bench-prod.mjs --phase chat --chat 10       # /api/chat, batches of ≤12 per 5-min window
node scripts/bench-prod.mjs --phase summarize            # percentiles (linear interpolation)
```

| Endpoint (what each request actually does) | Cold (first hit after idle) | Warm p50 | Warm p95 | n |
|---|---|---|---|---|
| `GET /health` — diagnostic, not a bare ping: every call runs a **real Turso write probe** (upsert + read-back + delete), a CPCB feed probe, scheduler snapshot and webhook assertion | 7.6 s | 3.5 s | 6.0 s | 30 |
| `POST /api/chat` — full answer path: rate-limit check (DB) → intent routing → **on-device SmolLM2-135M inference (CPU)** → RAG grounding gate → streamed reply | **12.4 s** (lambda init + SLM load) | **7.9 s** | **9.3 s** | 30 |

Readings that matter for judges:

- **Every one of the 30 chat answers came from `engine: local-slm`** — the
  on-device SLM, zero third-party model calls in the reply path, zero failures.
- The **cold chat hit is a one-time cost per lambda instance** (frozen-process
  init + model load ≈ 12.4 s); warm instances answer in ~8 s end-to-end,
  which is a 135M-parameter model *generating tokens on a shared CPU* while
  paying two database round-trips — not a cached canned string.
- `/health`'s p50 is dominated by its deliberate self-verification (the write
  probe alone is ~2.4 s of Turso time). A bare liveness ping of the same app
  is sub-second; we chose proof-of-persistence over a cheap 200 OK.
- Cold/warm deltas are exactly the serverless trade-off we engineered around —
  see [Deployment](#deployment) for the zero-cold-start persistent-container
  option that ships in this same repo.

### Load & concurrency (25 simultaneous users, 8 s per surface)

Measured with `node scripts/load-test.mjs` against the standalone production
build — **zero 5xx** across all three surfaces, server RSS peak 0.9 GB inside
the container budget. The chat surface shows the shared rate limiter working:
exactly the 12-per-5-minute budget served, everything beyond it rate-limited
(`429`) instead of erroring.

| Surface | p50 | p90 | p99 | outcome |
|---|---|---|---|---|
| `GET /health` (diagnostic: write probe + scheduler) | 443 ms | 467 ms | 590 ms | 0 errors |
| `GET /api/air-quality` (data plane, cold cache + single-flight) | 220 ms | 358 ms | 972 ms | 0 errors |
| `POST /api/chat` (AI path; 12/5 min shared budget) | 22 ms | 29 ms | 48 ms | 12 served · 7 354 rate-limited · 0 errors |

## Quick start

```bash
git clone https://github.com/K-dubey09/aero.git
cd aero
npm install
npm run dev            # http://localhost:3000 — air data works with zero env
```

Optional services read from `.env.local` (git-ignored — see
[`.env.example`](.env.example) for every variable and where to get it):

```bash
cp .env.example .env.local
# GEMINI_API_KEY              → AI features (auto-negotiates the best Flash model)
# TURSO_DATABASE_URL / …TOKEN → persistent database (Turso integration names)
# TELEGRAM_BOT_TOKEN          → the AERO bot (TELEGRAM_DRY_RUN=1 logs sends locally)
# TELEGRAM_WEBHOOK_SECRET, CRON_SECRET, AUTH_SECRET → production hardening
```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Dev server with hot reload |
| `npm run build` | Production build (standalone output) |
| `npm start` | Run the standalone production server |
| `npm test` | 315 unit tests (CPCB engine, windows, NLP v2, tool bridge, routing modes, commands, scheduler, quota, crypto, local SLM gates, RAG core, WCAG contrast…) |
| `npm run e2e` | 46-check end-to-end harness (mock Gemini + standalone server) |
| `npm run smoke:slm` | Downloads the SLM + embedder to /tmp and measures TTFT / tok-s / grounding (network needed) |
| `npm run lint` | ESLint (warnings are errors) |
| `node scripts/bench-prod.mjs` | Live production benchmark: cold/warm p50/p95 for `/health` and `/api/chat` against the deployed URL — see [Production performance](#production-performance--measured-on-the-live-deployment) |
| `node scripts/turso-push.mjs` | Apply/verify the schema on hosted Turso (idempotent) |
| `node scripts/capture-media.mjs` | Regenerate README screenshots + demo video (server on :3000; the video is uploaded as a release asset, not committed) |

## Deployment — two shipped targets, one artifact

The same standalone Next.js build runs on both targets; only the runtime
model differs. **The trade-off we are engineering around:** serverless
freezes idle processes, so a cold lambda pays process init plus a one-time
on-device SLM load before the first token (measured 12.4 s — see [Production
performance](#production-performance--measured-on-the-live-deployment)); a
persistent container never freezes, so the SLM stays resident and cold
starts simply do not exist.

| | **Vercel (live demo)** | **Render / Docker (persistent container)** |
|---|---|---|
| Files shipped in-repo | `vercel.json`, Turbopack postbuild lambda materialisation | `Dockerfile` (multi-stage, node:22-slim), `render.yaml` (one-click Blueprint), `.dockerignore`, `Caddyfile` reverse-proxy example |
| Process model | Serverless functions — scale to zero, freeze when idle | Always-on web service — the SLM loads once and stays in memory |
| Cold start | ~1–2 s lambda init + ~10 s first-time SLM load per fresh instance | **None** after boot |
| Local disk | Ephemeral (wiped per deploy) — durable state must live in hosted Turso (which is exactly what the app does) | Persistent per instance — SQLite-on-disk mode also works for a single-instance demo |
| Best for | Public judging link, zero cost, auto-scaling bursts | Always-on Telegram bot latency, expo/demo booths, air-gapped LAN demos |
| Costs | Free tier (Hobby) | Render free tier (spins down after 15 min idle — a paid instance is truly zero-cold-start) |

**When to choose which:** Vercel if you want the zero-ops public demo this
submission links to; Render/Docker when the evaluation criteria include
no-cold-start interactive latency or you need the bot reachable 24/7 without
frozen-function wake-ups.

**Docker (any host):**

```bash
docker build -t aeroguard-ai .
docker run -p 3000:3000 \
  -e TURSO_DATABASE_URL=... -e TURSO_AUTH_TOKEN=... \
  -e AUTH_SECRET=... -e CRON_SECRET=... \
  aeroguard-ai          # PORT/HOSTNAME respected; SLM downloads once on first chat
```

**Render (one-click):** Render Dashboard → New → Blueprint → point at this
repo — `render.yaml` carries the service, health check, Node 22 and env-var
scaffolding.

### Vercel walkthrough (the live demo)

1. Import the repo in Vercel (framework auto-detected).
2. Attach **Turso** (Settings → Integrations). The integration injects
   `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` — the exact names the app reads.
   No `DATABASE_URL` is needed anywhere, and a stray local file URL can never
   silently downgrade storage to ephemeral.
3. Add `AUTH_SECRET`, `GEMINI_API_KEY`, `CRON_SECRET`,
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (all in the dashboard).
4. Set the function region to **Mumbai (bom1)** — same region as the database,
   correct side of the AI provider's geo rules.
5. The Telegram webhook is **self-registering**: the first call to
   `GET /api/telegram/webhook` (and then once a day) asserts the registration
   with Telegram, including the signing secret. Zero manual setup.
6. Verify `GET /health` → `"db":"ok"`, `"dbTarget":{"kind":"turso-remote"}`.

The full walkthrough — Turso CLI, BotFather, secrets without leaks, cron
verification — is in [`docs/deployment.md`](docs/deployment.md).

## Security

- **AI endpoints** (`/api/chat`, `/ai-insights`, `/briefing`, `/asr`) are
  same-origin guarded — cross-site calls get 403 before any model quota is
  spent — and rate-limited per account/IP through the DB-backed limiter.
- **Telegram webhook** validates Telegram's secret-token header
  (`TELEGRAM_WEBHOOK_SECRET`) and refuses unconfigured bots.
- **Cron + admin routes** require `Authorization: Bearer $CRON_SECRET`
  (headerless pingers may use `?key=$CRON_SECRET`).
- **At rest**: AES-256-GCM field encryption keyed from `AUTH_SECRET`,
  scrypt password hashing, HMAC-signed session cookies. Secrets live only in
  platform env vars — never in the repo, never in logs.

## Testing & CI

- **325 unit tests** pin down the CPCB engine and averaging windows, the agent
  tool loop and NLP tool bridge, brain-mode routing, Telegram commands, the
  local SLM prompt/validation/grounding gates, the RAG core (dimension/finiteness
  validation, ranking, purge, dedupe), the scheduler cooldowns, quota
  classification, cache behaviour, crypto round-trips (incl. key rotation and
  the fail-closed secret guard) and the theme's WCAG contrast ratios. CI also
  enforces a **c8 coverage floor** (65% lines / 70% branches / 70% functions).
- **`npm run e2e`** — a 46-check harness that boots the standalone server with
  a mock Gemini API and walks the whole stack: streaming chat, bot webhook,
  scheduler tick, digest gating, health, cooldown idempotence.
- **GitHub Actions** runs seven blocking jobs on every push — lint 0/0 +
  strict typecheck + dependency audits (prod high+, all-deps critical), unit
  tests + coverage floor on Node 22 AND 24, production build + the E2E
  integrity harness + the agent-loop harness + a zero-5xx load smoke, a REAL
  on-device SLM inference (not a mock), an axe-core WCAG audit of the rendered
  DOM (light/dark × mobile/desktop) with keyboard checks, and gitleaks secret
  scanning over the full history. `main` is branch-protected: nothing merges
  (or deploys) until all seven are green, for anyone — see
  [`PROCESS.md`](PROCESS.md). PRs additionally assert `/api/ai-status` on the
  Vercel preview deployment (and require it to be genuinely `live:true`)
  before merge. Dependabot sends grouped weekly npm + Actions updates. See
  [`.github/workflows/`](.github/workflows/).

## Documentation

| Document | Contents |
|---|---|
| [`PROCESS.md`](PROCESS.md) | The operating manual: branch protection, the working cycle, every gate, versioning, deployment, submission checklist |
| [`SECURITY.md`](SECURITY.md) | Security policy and the implemented protections, layer by layer |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | The code contract: repository rules, quality gates, standards, module hierarchy |
| [`docs/agent.md`](docs/agent.md) | The agent architecture: control plane, tool executors, NLP bridge |
| [`docs/deployment.md`](docs/deployment.md) | Vercel + Turso + Telegram + cron, step by step |
| [`docs/telegram-bot.md`](docs/telegram-bot.md) | AERO's commands, control plane, linking flow, security model |
| [`docs/accuracy.md`](docs/accuracy.md) | CPCB methodology, windows, verified case studies, limits |
| [`AeroGuard-Project-Report.pdf` (release asset)](https://github.com/K-dubey09/aero/releases/download/v4.2.0/AeroGuard-Project-Report.pdf) | IEEE-style project report (chapters, list of tables/figures, references) |
| [`report/`](report/) | Report sources (LaTeX + cover + diagram generator) |

## Assumptions

The decisions below are deliberate engineering trade-offs; each one is
visible in the UI or API rather than hidden:

1. **Ground data can be sparse.** CPCB publishes CAAQMS monitor readings with
   a lag and some stations drop out for hours. Where no monitor covers the
   requested point, AERO falls back to the CAMS model estimate, re-indexed
   through the same CPCB breakpoints, and **labels the source on screen**
   (`CAM model estimate` chip / `aqiBasis` field) instead of implying it is
   sensor data.
2. **Keyless CPCB access is acceptable for evaluation.** The app uses
   data.gov.in's documented public sample key by default; an operator can
   register a free personal `DATA_GOV_IN_API_KEY` for higher limits. No
   proprietary or scrape-based feed is used.
3. **Serverless storage is ephemeral; truth lives in the database.** On
   Vercel, local disk is wiped on every deploy, so all durable state (family
   profiles, alert settings, chat memory, brain-mode preferences, caches) is
   stored in hosted Turso (libSQL). A stray local `file:` URL can never
   silently downgrade production storage.
4. **AI quota is a shared, finite resource.** The Gemini free tier can rate-
   limit or retire model names at any time, so every AI surface degrades to a
   deterministic path (AERO Lite NLP engine, canned briefings) rather than
   erroring — and the brain-mode control plane lets the user choose that path
   deliberately.
5. **Telegram's webhook timeout (~30 s) bounds agent work.** The Telegram
   path runs the same agent loop under a stricter wall-clock budget than the
   web chat; anything slower is answered by the fast-path or NLP engine.
6. **Users mix languages.** English, Hindi and Hinglish are treated as
   first-class input everywhere (chat, NLP intents, Telegram commands);
   responses match the user's language.
7. **Single-tenant scheduler.** The built-in cron jobs assume one deployment
   per database; `CRON_SECRET` gates the endpoints so only the operator's
   pinger can trigger work.
8. **Small-model honesty.** The on-device SLM (≤150 MB) writes every chat
   reply as a verified REWRITE of deterministic, fact-built answers — it is
   never asked to reason freely, its output must repeat the real numbers AND
   preserve the advice direction (`adviceConsistent`), and the deterministic
   skeleton answers whenever verification fails. Family profiles are never
   embedded (privacy stays encrypted at rest).

## Attribution & data sources

- Ground stations: CPCB CAAQMS real-time publication via [data.gov.in](https://data.gov.in) (keyless public sample key; optional own key)
- Model data & weather: [Open-Meteo](https://open-meteo.com) (CC-BY 4.0), powered by CAMS global composition forecasts
- Geocoding & reverse geocoding: [Open-Meteo Geocoding](https://open-meteo.com/en/docs/geocoding-api) and [OSM Nominatim](https://nominatim.org)
- AQI methodology: CPCB *National Air Quality Index* (India, 0–500 scale)
- Guidelines: WHO Global Air Quality Guidelines (2021)
- On-device models: [SmolLM2-135M-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct) (Apache-2.0, ONNX build by onnx-community) and [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5) (MIT) — both runtime-downloaded, never redistributed in the repo

## License

MIT — see [LICENSE](LICENSE).
