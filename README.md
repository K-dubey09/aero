<div align="center">

# AeroGuard AI

### India's Air Quality Command Center — with AERO, an AI air copilot in your pocket and on Telegram

Ground-station CPCB AQI for any locality · CAMS hourly forecast · AERO agentic copilot ·
AI briefings & insights · family health shield · predictive Telegram alerts · PWA

[Live app](https://h2-s-air-mitra-2026.vercel.app/) · [Demo video](https://github.com/K-dubey09/aero/releases/download/v4.2.0/aeroguard-demo.mp4) · [Project report (PDF)](https://github.com/K-dubey09/aero/releases/download/v4.2.0/AeroGuard-Project-Report.pdf) · [Setup guide](docs/deployment.md)

[![CI](https://github.com/K-dubey09/aero/actions/workflows/ci.yml/badge.svg)](https://github.com/K-dubey09/aero/actions/workflows/ci.yml)
![Next.js 16](https://img.shields.io/badge/Next.js-16-black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)
![Tests](https://img.shields.io/badge/unit%20tests-451%20%2B%20E2E-brightgreen)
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
  banned, typecheck and dependency audit as blocking gates, 451 unit tests +
  a 46-check E2E harness, CI-enforced size ceilings (no production file
  exceeds 420 lines), a documented modularity contract
  ([`CONTRIBUTING.md`](CONTRIBUTING.md)) and the full process in
  [`PROCESS.md`](PROCESS.md).

### How the evaluation criteria map onto the project

| Criterion | Where it lives |
|---|---|
| **Code Quality** — structure, readability, maintainability | One job per module: the big engines are decomposed into focused packages (`src/lib/air-data/`, `agent/`, `telegram/`, `nlp/`, `ai/`, `scheduler/`, `db/`, `local-ai/`) behind stable facades; every production file ≤ 420 lines and every function ≤ 320 lines — **CI-enforced ESLint ceilings**; zero-warning ESLint bans `any`, non-null assertions and unused code; `tsc --noEmit` is a gate; architecture documented in the README + [`docs/agent.md`](docs/agent.md) + [`CONTRIBUTING.md`](CONTRIBUTING.md) |
| **Security** — safe and responsible implementation | AES-256-GCM field encryption, scrypt passwords, signed sessions; same-origin + rate limits on AI endpoints; secret-token-validated Telegram webhook; `Bearer`-gated cron; security headers everywhere; no secrets or weights in the repo — see [`SECURITY.md`](SECURITY.md) |
| **Efficiency** — optimal use of resources | In-process 135M SLM (no second server); event-triggered RAG embeddings with body-hash dedupe; DB-mediated serving so users never wait on upstreams; single-flight caches; bounded tool hops and wall-clock budgets; repo < 10 MB with runtime-downloaded weights |
| **Testing** — validation of functionality | 451 unit tests (CPCB engine + windows, agent loop, brain routing, grounding gates, RAG core + owner scoping, guard rails, scheduler, quota, crypto, WCAG contrast, negative-path API suites, cross-surface consistency guards) + 46-check E2E harness + CI matrix on Node 22 and 24 |
| **Accessibility** — inclusive and usable design | Skip-to-content link, `role="log" aria-live` chat transcript, labelled dialogs, `aria-pressed` toggles, global `:focus-visible` indicator, `prefers-reduced-motion` honoured in CSS **and** framer-motion, English/Hindi/Hinglish input as first-class — and a unit test that converts the theme tokens through the CSS Color 4 pipeline and asserts **WCAG AA (≥ 4.5:1) for every rendered text pair** in both light and dark themes |
| **Problem Statement Alignment** — relevance to the stated problem | Built around the urban-air persona end to end: station-first CPCB accuracy, family health shield, personal alert thresholds, predictive Telegram warnings, activity guidance, multilingual chat — every feature above traces to an air-quality need, not to generic AI demo |

## Data integrity & consistency

Every number the app prints next to another number must belong to the same
story. That contract is enforced in code and locked in by tests:

1. **One ranking rule, by value.** "Your location vs network" is computed
   server-side with a single shared function (`rankFor` in `src/lib/aqi.ts`):
   competition ranking over the exact rows on screen — 1 + cities with a
   strictly higher AQI, ties sharing the better rank, no-data rows never
   outranking a value, a no-data reading having no rank at all. Deriving a
   rank by id-matching a list position is impossible now and guarded by a
   source-level CI test.
2. **One snapshot, one read path.** `/api/compare` returns an atomic
   `CompareSnapshot`: the city list from the shared backend sweep cache and
   the user's reading through the SAME cache the dashboard gauge uses
   (station-first), so the rank, the user's AQI and the list always agree —
   a reading above every city shows as #1, not as a stale list position.
3. **Timestamps you can trust.** Each compare row carries its observation
   instant (official CPCB feed time or model hour); the UI shows
   "snapshot HH:MM IST" and the dashboard shows "reading HH:MM IST · fetched
   N min ago". UTC feed instants are converted with the Asia/Kolkata
   timezone (`istClock`, unit-tested) instead of a blind slice.
4. **Honest labels.** The ranking header states "official CPCB ground
   monitors where available · CAMS model estimates elsewhere"; model-only
   rows carry a `≈` marker with an explanatory tooltip, and the AERO
   verdict on your rank uses the same vocabulary.
5. **One read path for every answering surface.** The dashboard, the compare
   page, AERO's chat answers and the Telegram bot all pull air data through
   the same `data-store` cache — none of them touches an upstream API
   directly. That invariant is locked by source-level CI tests that fail if
   any surface ever regresses to a private fetch or its own AQI math
   (`tests/unit/compare-consistency.test.ts`).

The v4.7.0 release fixed a real user-reported inconsistency (a pinpoint
reading displayed against a stale list position — "#30 of 67 — 314" while
#1 read 288); v4.8.0 locked the remaining surface end to end. The full
post-mortems live in [`CHANGELOG.md`](CHANGELOG.md).

## The data plane — pre-calculated, three-tier (v4.9 / hardened v4.10)

A refresh should never make you wait on a government API. Since v4.9 the
backend keeps its data **pre-calculated in three tiers**, read top-down on
every request:

| Tier | Store | Retention | Answers in |
|---|---|---|---|
| **L1** | process memory (per instance) | bounded hot set | ~0 ms |
| **L2** | **Upstash Redis** (`aero:cache:*`, shared by every instance) | **AQI · rank · prediction: 10–15 min** · geocode: 24 h | ~1–2 ms |
| **L3** | Turso (Prisma `DataCache`) — permanent source of truth | until refreshed | ~10–100 ms |
| upstream | CPCB feed + Open-Meteo CAMS | — | only on a cold miss, TTL expiry or Hard Refresh |

- **Pre-calculated, not re-fetched.** The moment any instance fetches +
  calculates a snapshot it writes it down into ALL tiers, so every other
  instance — and every serverless cold start — serves the finished answer
  instead of re-fetching Open-Meteo at request time.
- **Resilient write order — the DATABASE commits FIRST (v4.10).** Every
  refresh (hard refresh, cron prefetch, the periodic refresher) lands its
  delta upsert in Turso **before** the shared Redis tier is overwritten, and
  only then does the caller proceed. The change is real the moment the
  database commits (that is also the instant the RAG re-embed trigger fires);
  during the DB→Redis window readers are never blocked — fresh cache copies
  or the already-updated database answer them. Unit-tested order contract
  (`tests/unit/kv-cache-redis.test.ts` — "RESILIENT ORDER").
- **One methodology on every surface (v4.10).** The compare grid now computes
  its model rows through the SAME official CPCB averaging windows as the
  dashboard snapshot — before v4.10 the grid read raw instantaneous CAMS
  values while the gauge read 24 h/8 h windowed averages, so one coordinate
  could read 325 on the dashboard and 371 on compare (a live-caught defect).
  `/api/compare` also refuses to invent a phantom user at (0,0) when the
  coordinate params are missing (`parseUserPoint`), which previously produced
  a bogus "you: rank 2 of 1" and cached a fake Null-Island place.
- **Delta database writes.** Every `DataCache` row stores the SHA-256 of its
  payload; the upsert is one atomic statement (`ON CONFLICT … WHERE hash
  differs`) that touches the row ONLY when the data actually changed —
  identical snapshots cost zero database writes (verified live: a Hard
  Refresh with unchanged data leaves `updatedAt` byte-identical).
- **Redis vanished? Turso answers.** If a Redis key expires or the whole tier
  disappears, L3 serves and repopulates Redis automatically; if Redis is
  unreachable entirely, the deployment fails soft onto L1+L3 (zero downtime)
  and the tier self-heals after a 60 s cooldown on persistent hosts. The live
  tier state is reported by `/api/ai-status` (`dataCache.redis`).
- **Edge tier (v4.11).** The public, place-derived GETs (`/api/air-quality`,
  `/api/compare`, `/api/geocode`) now carry CDN cache headers
  (`s-maxage` + `stale-while-revalidate`), so repeat loads of the same place
  are answered at the edge in milliseconds — across every instance and every
  cold start, even with no Upstash tier configured. Soft/hard refresh stay
  `no-store` and always reach the function.
- **Region colocation (v4.11).** `vercel.json` pins `regions: ["bom1"]` —
  the functions run in Mumbai, next to the ap-south-1 Turso database and the
  users, removing the cross-ocean database round trip that dominated cold
  latency.
- **Fast cold path even when the CPCB gateway is down (v4.11).** A failed
  data.gov.in attempt is negatively cached for 10 minutes (memory + shared
  store) and the page walk stops at the first fully failed page, so cold
  fetches fall straight through to the labelled model estimate instead of
  burning their timeout chain.
- **User data plays a different, stricter game** (`src/lib/user-cache.ts`):
  the DATABASE is the source of truth. Reads are cached under a **long 24 h
  TTL** (family, saved places, agent settings); a user mutation is written to
  DB **and Redis together**; a hard refresh re-reads the database even while
  the cached copy still has TTL left. Reads and page loads NEVER write user
  data. Only ciphertext ever enters the shared cache — decryption happens at
  serve time.
- **The RAG corpus updates exactly when the air moves.** Because unchanged
  payloads skip the database write, the triggered embedding pipeline
  (`rag.ts`) re-embeds only real changes — the on-device SLM and NLP answers
  keep citing the freshest stored numbers, never stale ones.

Verify the whole matrix yourself with the bundled mock Redis REST server:

```bash
node scripts/mock-upstash.mjs                    # local Upstash REST stand-in
UPSTASH_REDIS_REST_URL=http://127.0.0.1:9375 \
UPSTASH_REDIS_REST_TOKEN=local npm start         # then watch /api/ai-status
```

## Requirement traceability — Challenge 6, item by item

Every requirement of the *Urban Air Quality Assistant* brief maps to named
modules and named test suites — nothing is a demo-only stub:

| Challenge 6 requirement | Implementation | Verified by |
|---|---|---|
| Live CPCB AQI (0–500) for any Indian locality | `src/lib/air-data/snapshot.ts` (station-first merge), `air-station.ts`, `cpcb/` feed parsers | `aqi.test.ts` · `cpcb.test.ts` · `predictive-crossing.test.ts` |
| Hourly CAMS forecast + official averaging windows | `cpcbWindowed` in `src/lib/aqi.ts`, hourly series in `air-data/snapshot.ts` | `cpcb-windows.test.ts` · `aqi.test.ts` |
| English / Hindi / Hinglish responses | `src/lib/nlp/` (intents + language routing), `telegram/` pipeline, `local-ai/prompt.ts` | `nlp-chat.test.ts` · `telegram-bot.test.ts` · `local-ai.test.ts` |
| Smart, tool-using assistant | `src/lib/agent/` (loop, tools, memory), `src/lib/ai/` provider routing | `agent.test.ts` · `nlp-tool-bridge.test.ts` |
| Individual family health profiles | `/api/family` + `src/lib/health.ts`, AES-256-GCM at rest in `crypto.ts` | `health.test.ts` · `auth-crypto.test.ts` · `crypto-guard.test.ts` |
| ~2-hour predictive Telegram alerts | `src/lib/scheduler/` (tick + runners), `alerts.ts` crossing forecast, `telegram/alerts.ts` | `scheduler.test.ts` · `alerts.test.ts` · `predictive-crossing.test.ts` |
| Low-emission routines & indoor air guidance | `planActivities` + `indoorEstimate` in `src/lib/analytics.ts`, indoor simulator card | `analytics.test.ts` |
| Sustainable commute impact | Activity verdicts (walk/cycle) in `planActivities`, hourly activity strip | `analytics.test.ts` |
| Weekly air report | `src/lib/weekly-digest.ts` + `/api/cron/weekly-digest` | `weekly-digest.test.ts` |
| Multilingual PWA, accessible | `public/manifest.webmanifest`, WCAG-AA token pipeline, ARIA contracts | `a11y.test.ts` + axe-core CI job (light/dark × mobile/desktop) |
| Cross-surface data consistency | `rankFor` + one `data-store` read path, atomic `/api/compare` | `compare-consistency.test.ts` |

## Release notes

**Current release: v1.0.0 — the deployment base release.** Semver resets to a
clean base for the production deployment (the 1.0.0.0 deploy target is
published as 1.0.0); the engineering lineage v4.2 → v4.11.0 is preserved in
[CHANGELOG.md](CHANGELOG.md). v1.0.0 finalises the canonical environment-key
set (every key the code reads matches the deployment dashboard exactly,
including `APP_URL` and `TELEGRAM_CHAT_ID`), runs the shared rate-limit
window on Upstash Redis first (the database only answers when Redis is down),
adds a retrieval decode cache, and grows the grounded knowledge store to 21
scenario chunks.

The full version history — the v4.6 audit hardening, the v4.5 quality
system, the v4.4 SLM-first brain and the v4.3 on-device SLM + RAG releases —
lives in [`CHANGELOG.md`](CHANGELOG.md).

## One brain, your choice — on-device by default

### Choose your brain (web chat settings row ⇄ `/mode` on Telegram)

Every user picks how AERO answers — the choice is stored per chat/account in
Turso (`src/lib/user-settings.ts`) and **syncs across both surfaces**:

| Mode | What happens | Where to set it |
|---|---|---|
| **auto** (default) | The on-device SLM answers, grounded in our live AQI database via RAG — zero remote quota; deterministic intents stay instant | gear icon in the chat panel · `/mode auto` |
| **nlp** | ALWAYS the deterministic NLP engine — zero quota, instant, still runs agent tools; the SLM stands down | gear icon · `/mode nlp` |

The retired `gemini` mode is accepted for compatibility and stored as `auto`
(it can no longer steer any reply to a remote model).

## Private by construction — per-owner AI, guard rails on every path (v4.11)

Family data now lives in the RAG store as **per-user vector clusters**, and
the retrieval of that cluster is provably owner-only:

- **Your family, only your cluster.** Every family member change refreshes a
  private `family-note` chunk scoped `user:<your-uid>` (server-side, from the
  encrypted DB rows — never from client-supplied context). AERO's answers on
  web and Telegram are grounded in the asker's OWN family data; other AQI and
  knowledge chunks stay public to everyone.
- **Names never enter a vector.** The embedded text is de-identified
  (age group, conditions, outdoor hours, place — no names); the full context
  line rides beside the vector as AES-256-GCM ciphertext and is decrypted only
  at retrieval time, only for the matching owner.
- **Owner scoping is enforced twice** — in SQL (`AND (kind <> 'family-note' OR
  scope = ?)`) and again in the pure ranker — so no corrupted row, no future
  caller and no prompt trick can pull another account's cluster. Guests see
  zero family data. Personalised answers are cached and embedded
  owner-scoped too.
- **Guard rails on every path.** Every user message (web + Telegram) is
  sanitised before any prompt is built; every stored string (RAG bodies, tool
  results) is neutralised before it enters a prompt (indirect prompt
  injection cannot speak as the system); every composed answer is scrubbed
  for cross-user identifiers before it leaves the server. The worst an
  injected question can achieve is to influence the ATTACKER'S OWN reply.
  The four layers are pure, unit-tested functions in `src/lib/guardrails.ts`.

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
6. **The refresh cycle respects the upstream's own rhythm.** Open-Meteo's
   global forecast models run roughly every 6 hours, regional models every
   1-3 hours, and CAMS publishes hourly output — standard forecast fields are
   hourly, not a live 10-30 minute stream (only the satellite radiation API
   offers sub-hourly intervals). The pipeline is built around that reality:
   the app serves a 10-minute-fresh pre-calculated snapshot from its own
   Redis/database tiers, the background heartbeat re-pulls each hot place
   every 12 minutes, and the hash-guarded delta write simply becomes a no-op
   between model runs — so upstream APIs see one polite request per place per
   cycle instead of a stampede, and a Hard Refresh returns the newest hourly
   run (whose values may legitimately equal the previous hour's).

The full methodology, verified case studies and known limits:
[`docs/accuracy.md`](docs/accuracy.md).

## AERO is now an agent — with a control plane

The chat used to see ONE pre-baked data block and refuse everything else.
Now a single tool-using brain (`src/lib/agent/` — loop, tools, routing behind
a stable facade) serves **both** the web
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

AERO Lite v2 (`src/lib/nlp/`) is a 30+-intent deterministic engine —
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
├─ src/lib: aqi.ts (pure CPCB engine) · air-data/ (snapshot·compare·geocode)
│            data-store.ts + kv-cache.ts + redis.ts + user-cache.ts + data-delta.ts
│              (three-tier data plane: memory → Upstash Redis → Turso, delta writes)
│            agent/ (tool loop) · nlp/ (30+ intents + tool bridge)
│            ai/ (provider routing) · local-ai/ + local-brain.ts (on-device SLM)
│            rag.ts (triggered, owner-scoped embeddings) · guardrails.ts (AI safety belt)
│            user-settings.ts (control-plane KV)
│            telegram/ · scheduler/ · db/ · messaging.ts · push-client.ts
└─ Prisma + @prisma/adapter-libsql ← hosted Turso (libSQL), Mumbai
```

Data flow: **CPCB feed + Open-Meteo CAMS → CPCB engine → memory · Upstash
Redis (TTL 10–15 min) · Turso → CDN edge → API → UI/bot**. Freshly calculated
snapshots land in all three tiers at once; the scheduler refreshes stored data
every 12 minutes (staggered, single-flight) so page loads never wait on
upstreams. The full architecture, written from the code, lives in
[`ARCHITECTURE.md`](ARCHITECTURE.md).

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
# UPSTASH_REDIS_REST_URL / …TOKEN → shared pre-calculated cache tier (optional —
#                               the same vars power the deployment-wide rate limits)
# TELEGRAM_BOT_TOKEN          → the AERO bot (TELEGRAM_DRY_RUN=1 logs sends locally)
# TELEGRAM_WEBHOOK_SECRET, CRON_SECRET, AUTH_SECRET → production hardening
```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Dev server with hot reload |
| `npm run build` | Production build (standalone output) |
| `npm start` | Run the standalone production server |
| `npm test` | 451 unit tests (CPCB engine, windows, NLP v2, tool bridge, routing modes, commands, scheduler, quota, crypto, local SLM gates, RAG core + owner scoping, guard rails, WCAG contrast, negative-path API suites…) |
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
   `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` — the ONLY credential pair the
   app reads (v4.10 retired every `DATABASE_URL` / `DATABASE_AUTH_TOKEN` /
   `LIBSQL_*` alias), and a stray local file URL can never silently downgrade
   storage to ephemeral.
3. Add `AUTH_SECRET`, `GEMINI_API_KEY`, `CRON_SECRET`,
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (all in the dashboard) —
   these exact names are the only ones the code reads (v4.11 retired the
   `NEXTAUTH_SECRET` and `GOOGLE_*` aliases too).
4. The function region is pinned to **Mumbai (bom1)** in `vercel.json` — same
   metro as the database and the users.
5. Check `/health` → `dbTarget`: if the host starts with `dpl-` the production
   environment is on a PER-DEPLOYMENT BRANCH database (data wiped on every
   redeploy) — point the Turso integration's Production environment at your
   main database, or add the `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` pair
   manually, then redeploy.
6. The Telegram webhook is **self-registering**: the first call to
   `GET /api/telegram/webhook` (and then once a day) asserts the registration
   with Telegram, including the signing secret. Zero manual setup.
7. Verify `GET /health` → `"db":"ok"`, `"dbTarget":{"kind":"turso-remote"}`
   with NO `dpl-` prefix in the host.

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

- **451 unit tests** pin down the CPCB engine and averaging windows, the agent
  tool loop and NLP tool bridge, brain-mode routing, Telegram commands, the
  local SLM prompt/validation/grounding gates, the RAG core (dimension/finiteness
  validation, ranking, purge, dedupe), the scheduler cooldowns, quota
  classification, cache behaviour (including the v4.9 three-tier data plane:
  Redis promotion/recovery/fail-soft, delta writes, user-cache hard-refresh
  semantics), crypto round-trips (incl. key rotation and the fail-closed
  secret guard) and the theme's WCAG contrast ratios. CI also enforces a
  **c8 coverage floor** (65% lines / 70% branches / 70% functions).
- **`npm run e2e`** — a 46-check harness that boots the standalone server with
  a mock Gemini API and walks the whole stack: streaming chat, bot webhook,
  scheduler tick, digest gating, health, cooldown idempotence.
- **GitHub Actions** runs seven blocking jobs on every push — lint 0/0 +
  strict typecheck + **environment-variable parity** (every runtime env var
  documented in `.env.example`, enforced since v4.9) + dependency audits
  (prod high+, all-deps critical), unit tests + coverage floor on Node 22 AND
  24, production build + the E2E integrity harness + the agent-loop harness +
  a zero-5xx load smoke, a REAL on-device SLM inference (not a mock), an
  axe-core WCAG audit of the rendered DOM (light/dark × mobile/desktop) with
  keyboard checks, and gitleaks secret scanning over the full history.
  `main` is branch-protected: nothing merges (or deploys) until all seven are
  green, for anyone — see [`PROCESS.md`](PROCESS.md). PRs additionally assert
  `/api/ai-status` on the Vercel preview deployment (and require it to be
  genuinely `live:true`) before merge. Dependabot sends grouped weekly npm +
  Actions updates. See [`.github/workflows/`](.github/workflows/).

## Documentation

| Document | Contents |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | The system architecture, written from the code: every module, every flow, the invariants |
| [`CHANGELOG.md`](CHANGELOG.md) | The full version history: what every release changed and why |
| [`PROCESS.md`](PROCESS.md) | The operating manual: branch protection, the working cycle, every gate, versioning, deployment, submission checklist |
| [`SECURITY.md`](SECURITY.md) | Security policy and the implemented protections, layer by layer |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | The code contract: repository rules, quality gates, standards, module hierarchy |
| [`RESTART_CONTEXT.md`](RESTART_CONTEXT.md) | The full project context: state, architecture decisions, how to verify everything after picking this repo up cold |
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
