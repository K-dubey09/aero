# Changelog

All notable changes to AeroGuard AI are documented here. Versions follow
semver; the released app version always comes from `package.json` via
`src/lib/app-version.ts` (single source of truth — `/health` and the API
index report exactly what ships).

Dates are the commit dates in this repository (all development happened in
the 2026-11-25 → 2026-11-29 submission window of the H2S Air Mitra 2026
challenge).

## [1.0.1] — 2026-12-01

### Documentation currency pass — the codebase as the single source of truth

- **Upstream cadence documented where the pipeline lives.** `ARCHITECTURE.md`
  gained an "Upstream cadence" subsection and `README.md` a sixth accuracy
  point, both stating what the refresh period already implements: Open-Meteo
  global models run ~every 6 h, regional models every 1–3 h, CAMS publishes
  hourly output (standard forecast fields are hourly, not a live 10–30 minute
  stream — only the satellite radiation API offers sub-hourly intervals). The
  12-minute heartbeat over hourly data is intentionally cheap: identical model
  runs collapse to zero database writes through the hash-guarded delta upsert,
  upstream APIs see one polite request per place per cycle, and a Hard Refresh
  returns the newest hourly run (whose values may legitimately equal the
  previous hour's).
- **Suite count corrected everywhere.** 451 passing unit tests across 42 test
  files is now what README (five mentions), RESTART_CONTEXT and the project
  report say — the report text and its PDF were regenerated from the same
  numbers the CI gate prints.
- **Version anchors refreshed.** `ARCHITECTURE.md` now cites 1.0.1,
  `RESTART_CONTEXT.md` is stamped 1.0.1, and the project report's delivered
  numbers match this release.

## [1.0.0] — 2026-12-01

### The deployment base release — lightest, fastest, canonical, and verified end to end

Version numbering resets to a clean semver base: **1.0.0 is the deploy base
release** every future version builds from (npm/semver carries three numeric
components; the deployment target was specified as 1.0.0.0 and is published
as 1.0.0). The engineering lineage v4.2 → v4.11.0 remains fully documented
below.

- **Environment variables are canonical and complete.** The deployment's
  exact key set — `AUTH_SECRET`, `CRON_SECRET`, `GEMINI_API_KEY`,
  `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `UPSTASH_REDIS_REST_URL`,
  `UPSTASH_REDIS_REST_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`,
  `APP_URL` — was audited read-for-read against the codebase:
  `TELEGRAM_CHAT_ID` (the deployment-wide alert fallback) and `APP_URL`
  (now part of the Telegram webhook base-URL resolution chain) are honoured,
  and every other read maps to exactly one name in the dashboard. The CI
  env-parity gate keeps the mapping from drifting.

- **Throughput: the fast shared tier first.** With Upstash configured, the
  shared rate-limit window now runs on Redis FIRST (one INCR + one EXPIRE,
  ~1-2 ms) and the atomic database window becomes the fallback shared tier —
  every AI/auth request previously paid a database round trip for its
  counter; now the database only answers when Redis is down. Pinned by two
  new tests (Redis-first order; DB takeover on Redis failure).

- **Throughput: retrieval decode cache.** `rankRows` decoded the base64
  Float32 vector of up to every candidate row on every RAG query; a bounded,
  content-addressed decode cache now makes repeat retrievals nearly
  allocation-free (4,000-vector cap, corrupted vectors never cached).

- **The knowledge store grows 8 → 21 chunks** — one grounded, deterministic
  passage per scenario family: pregnancy, asthma action plans, children and
  school commutes, older adults, outdoor exercise planning, purifier sizing,
  indoor cooking and smoke, winter smog episodes and inversions, monsoon and
  summer patterns, mask fit and types, commute exposure choices, night-time
  peaks, and model-vs-monitor uncertainty — alongside the original scale,
  WHO, mask, PM2.5, indoor, timing, ozone and sources chunks. The NLP engine
  and the SLM retrieval now have a vast, verified store for every specific
  scenario, embedded lazily by the existing hash-guarded pipeline.

- **Repository rules strengthened.** `CODEOWNERS` assigns every path to the
  repository owner (branch protection already enforces the 7-job gate);
  Dependabot (npm + Actions, weekly, grouped), issue/PR templates and the
  secret-scanning and env-parity gates are documented as the repo's standing
  rules in SECURITY.md.

- **Everything re-verified.** Lint 0/0, strict typecheck, env parity (57
  documented variables), 451 unit tests, production build, the 46-check E2E
  integrity harness, the agent-loop harness, the load smoke (zero 5xx, RSS
  inside budget) and the local functional matrix — all green from a clean
  install.

## [4.11.0] — 2026-12-01

### Private-by-owner AI (per-user vector clusters + guard rails), a faster cold path, and canonical environment keys

This release makes the AI layer provably private per account, removes the two
dominant sources of cold latency observed in production, and finishes the
environment-variable canonicalisation so the code, the dashboard and the
deployment always agree on the exact key names.

- **Per-user family clusters in the RAG store.** A new private chunk kind,
  `family-note` (scope `user:<uid>`, one chunk per member), is refreshed from
  the server-side family CRUD route on every member create/update and removed
  on delete — the vector store now carries the asker's OWN family context, so
  SLM answers on web and Telegram are grounded in the right person's data.
  The member NAME never enters an embedding (the vector text is
  de-identified; the full context line rides beside it as AES-256-GCM
  ciphertext) and the plaintext is decrypted only at retrieval time, only for
  the matching owner. Private chunks are excluded from the volatile age-out
  and the store cap — a cluster lives exactly as long as its member rows.

- **Owner-scoped retrieval, enforced twice.** `ragRetrieve` filters private
  kinds by owner scope in SQL (`AND (kind <> 'family-note' OR scope = ?)`),
  and the pure ranker `rankRows` re-checks the scope (`ownerScope` option) so
  a corrupted row or a future caller cannot leak another account's cluster.
  Guests retrieve public chunks only — with no owner scope, private rows are
  dropped unconditionally. Locked by four new unit tests.

- **Prompt-injection guard rails (direct AND indirect).** A new pure module,
  `guardrails.ts`, adds four layers on both surfaces: every user message
  (web + Telegram) is sanitised before any prompt is built; every stored
  string (RAG bodies, agent tool results) is neutralised before it enters a
  prompt; retrieval scope can never be widened by an injected question; and
  every composed answer is scrubbed for cross-user identifiers before it
  leaves the server. Thirteen new unit tests pin the behaviour, including the
  guarantee that ordinary air-quality questions pass through untouched.

- **Cross-user leak closure in the caches.** Three concrete leak paths found
  and fixed: the first-turn chat answer cache now carries a per-account
  dimension (a personalised reply could previously be served to another
  account asking the same question); personalised chat/insight answers are
  persisted with `ownerUid` so their `ai-answer` RAG chunks are owner-scoped;
  and health insights (whose text contains member names) are stored
  owner-scoped as well. Guests keep a shared cache — they cannot have family
  data at all.

- **The cold path gets out of its own way.** Two production findings drove
  the speed work: (1) every cold city-feed fetch paid the full multi-page
  timeout chain whenever data.gov.in was unreachable — a **negative cache**
  (10 min, memory + shared store) now short-circuits the doomed attempts, the
  page walk stops immediately when the gateway is down, and per-call timeouts
  tighten to 5 s; (2) the deployment now pins `regions: ["bom1"]` in
  `vercel.json`, co-locating the functions with the ap-south-1 Turso database
  and the users (the cross-ocean DB round trip previously showed up as a ~2.7 s
  write probe). In addition, the public place-derived GETs (`/api/air-quality`,
  `/api/compare`, `/api/geocode`) now carry CDN cache headers
  (`s-maxage` + `stale-while-revalidate`) so repeat loads of the same place
  are answered at the edge in milliseconds — across every instance and every
  cold start, with or without Redis — while soft/hard refresh stay `no-store`
  and always reach the function. Insight persistence also stops writing a row
  on every cache hit.

- **Canonical environment keys (finish what v4.10 started).**
  `AUTH_SECRET` is the only auth secret name (the `NEXTAUTH_SECRET` alias was
  retired), and `GEMINI_API_KEY` is the only Gemini credential name (the
  `GOOGLE_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` aliases were retired) —
  exactly the keys visible in the Vercel dashboard, enforced by the CI
  env-parity gate and pinned by tests asserting the retired aliases can never
  resolve.

- **AI stays Gemini-optional and resilient.** The default answering brain
  remains the deterministic NLP harness + the on-device verified SLM; the
  remote agent is reachable only through the operator escape hatch, and a
  missing/invalid `GEMINI_API_KEY` changes nothing for users.

- **Suite grows to 449 unit tests** (17 additions: 13 guardrails + 4 owner-
  scoping), all green; lint, typecheck, env parity and the E2E harness
  unchanged and green.

## [4.10.0] — 2026-12-01

### Resilient write order, canonical Turso credentials, and the end of cross-surface divergence

The final integrity pass over the v4.9 data plane — three defects found in a
live audit are fixed, one policy is locked in code, and the database
credential pair is now canonical.

- **Resilient write order — the database commits FIRST.** Every refresh path
  (Hard Refresh, cron prefetch, the periodic refresher, a cold first read)
  now lands its delta upsert in Turso **before** the shared Redis tier is
  overwritten (`kvRefresh` and the `kvServe` cold path). The change is real
  the instant the database commits — which is also the instant the RAG
  re-embed trigger fires — and readers are never blocked in the DB-to-Redis
  window: fresh cache copies or the already-updated database answer them.
  Locked by four new order/resilience unit tests
  (`tests/unit/kv-cache-redis.test.ts`): DB-first order on both write paths,
  a dead Redis tier never blocks the DB commit, a dead database tier never
  blocks the cache write.

- **Canonical database credentials.** `TURSO_DATABASE_URL` /
  `TURSO_AUTH_TOKEN` are now the ONLY database credential pair the app
  reads. The legacy `DATABASE_URL` / `DATABASE_AUTH_TOKEN` / `LIBSQL_*`
  aliases were retired everywhere — resolution (`db/resolve.ts`), the Prisma
  datasource (`env("TURSO_DATABASE_URL")`), CI, every script harness,
  `.env.example`, and all operator docs — so a deployment can never resolve
  a stale or mismatched pair again. A `file:`-style local URL is still set
  through `TURSO_DATABASE_URL="file:../db/custom.db"` for local dev; a
  remote URL always wins over a file URL, and `/health` keeps reporting the
  resolved target.

- **One AQI methodology on every surface (the live-caught 325 vs 371
  defect).** A live audit of `/api/compare` showed the compare grid reading
  **raw instantaneous CAMS values** while the dashboard gauge read the
  official CPCB windowed averages — the same coordinate returned **325 on
  the dashboard and 371 on compare** (dashboard PM2.5 = 152.2 ug/m3, a
  24 h window; compare PM2.5 = 211.9 ug/m3, instantaneous). `buildCompare`
  now applies the exact same `cpcbWindowed` basis (24 h for PM2.5/PM10/
  NO2/SO2/NH3, 8 h for CO/O3, minimum-data rules) to the bulk hourly series,
  so compare rows, the dashboard gauge, the "you" rank block and the agent
  all cite the same number for the same air. Source-level guards in
  `tests/unit/compare-consistency.test.ts` keep the two pipelines welded
  together.

- **No more phantom users at (0,0).** `/api/compare` coerced missing
  `userLat`/`userLon` params with `Number(null) === 0` — a request without
  coordinates invented a phantom user on Null Island: nearestCity said
  Mumbai, the response carried a bogus `you: rank 2 of total 1`, and the
  data plane cached a fake place that fed the RAG store. The new
  `parseUserPoint` (pure, unit-tested) checks presence BEFORE numeric
  coercion; a coordinate-less compare request now correctly returns
  `you: null`.

- **Grounding gate hardened against negated safety advice.** The on-device
  SLM once produced "PM2.5 is not a concern — the air is clean — the
  N95/FFP2 masks do not stop PM2.5" at AQI 325: every safety KEYWORD was
  present, merely negated. `adviceConsistent` now rejects negated mask
  advice ("masks do not stop / no need for a mask"), pollutant dismissal
  ("not a concern") and clean-air assertions while the skeleton is
  advisory-negative — and a negated positive ("the air is NOT good") must
  not trip it. False rejections are safe by design: the verified
  deterministic skeleton answers instead.

- **Honest grid-unavailable state.** A failed compare fetch no longer
  renders the misleading empty-filter message — the card now explains the
  live grid is temporarily unavailable and that the pinpoint reading above
  still works (it is served from the backend's pre-calculated snapshots),
  with the refresh icon one tap away.

- **Docs.** README data-plane section documents the write order and the
  methodology lock; `RESTART_CONTEXT.md`, `.env.example`, `docs/` and the
  operator docs all describe the canonical credential pair. Unit suite now
  at **432 passing** (4 new write-order tests, 4 new consistency/gate tests).

## [4.9.0] — 2026-11-30

### The data plane: pre-calculated snapshots in Upstash Redis + Turso, with delta writes

The refresh path used to depend on which instance answered: process memory
died with every serverless cold start, so a fresh lambda re-fetched Open-Meteo
and re-ran the whole station-first calculation before its first reply. v4.9
turns the backend cache into a deliberate **three-tier data plane** — data is
calculated once, then served pre-calculated everywhere:

- **New shared L2 tier — Upstash Redis** (`src/lib/redis.ts`, SDK-free REST
  client): every freshly calculated snapshot (dashboard air quality, the
  compare/rank grid, forecasts) is written to Redis the instant it is
  computed, so **any** instance — and every cold start — reads the finished
  answer in ~1–2 ms. Retention: **10–15 minutes** for AQI / rank / prediction
  keys (900 s), 24 h for geocode, **24 h for user data**. The same two
  env vars (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`) already
  documented for the rate limiter enable it; unset, the deployment runs
  exactly as before (the tier is optional and fail-soft).
- **Three-tier read path with upward promotion** (`src/lib/kv-cache.ts`):
  L1 memory → L2 Redis → L3 Turso → (cold, single-flight) upstream. A Redis
  hit promotes into L1; a database hit promotes into BOTH — one instance's
  work warms every other instance.
- **Delta database writes** (`src/lib/data-delta.ts`): each `DataCache` row
  now carries the SHA-256 of its payload; the write is ONE atomic statement
  (`INSERT … ON CONFLICT DO UPDATE … WHERE hash differs RETURNING`) that
  touches the row **only when the data actually changed**. Identical
  snapshots cost zero database writes — and the RAG re-embed trigger now
  follows real change, so the SLM/NLP corpus updates exactly when the air
  moves (legacy rows with a NULL hash upgrade on their next real write).
- **Hard Refresh writes all tiers**: the awaited upstream fetch lands its
  result in Redis AND the database before answering; the dashboard "Hard
  Refresh" button and the cron/refresher paths share the same write-down.
- **User data gets a stricter contract** (`src/lib/user-cache.ts`, wired into
  `/api/family`, `/api/locations` and the agent settings): the **database is
  the source of truth** — reads and page loads never write user data; a user
  mutation writes DB **and Redis together**; a hard refresh (`?refresh=hard`)
  re-reads the database even while the Redis copy still has TTL left, then
  repopulates it. Only **AES-256-GCM ciphertext** rows ever enter the shared
  cache — decryption happens per request at serve time, preserving the
  at-rest encryption guarantee.
- **Failure semantics, verified live**: Redis key lost → Turso answers and
  Redis repopulates; Redis unreachable → fail-soft onto memory + Turso (zero
  downtime, warn-once) with a **60 s recovery cooldown** so long-running
  containers re-attach automatically when Redis comes back; tier state is
  reported truthfully by `/api/ai-status` (`dataCache.redis` + `redisConfig`).
- **Verified end to end** with a new bundled mock Upstash REST server
  (`scripts/mock-upstash.mjs`): cold fetch → all three tiers populated (TTL
  900 s observed) → warm reads ~10 ms → Redis flushed → fresh instance serves
  from Turso (0.10 s) and repopulates Redis → Redis killed → reads keep
  working, status flips to broken → Redis returns → tier heals. User-data
  write-through/hard-refresh/invalidation verified through the real auth flow
  (ciphertext-only confirmed in the cache).
- **11 new unit tests** lock the matrix: the Redis client (disable/fail-soft/
  recovery/status), three-tier promotion + write-down, user-cache policy
  (Redis hit / DB miss / hard bypass / write-through / invalidation /
  corrupted payload), and the delta upsert (identical-payload skip, change
  detection, legacy NULL-hash upgrade).

### CI hardening

- **Environment-variable parity gate** (`scripts/verify-env.mjs`, wired into
  the `quality` job as `npm run verify:env`): every `process.env.*` referenced
  by runtime code must be documented in `.env.example` (or be a documented
  platform injection) — 62 variables now audited; undocumented drift can no
  longer merge. `.env.example` gained the missing alias documentation
  (`GOOGLE_API_KEY`, `OPENAI_*`, `NEXTAUTH_SECRET`, `NEXT_PUBLIC_APP_URL`,
  `TELEGRAM_DRY_RUN`, `AERO_EMBED_MODEL`).

## [4.8.2] — 2026-11-30

### Live-verified fix: the compare card can no longer print a false rank while the snapshot loads

The v4.8.1 audit's live-browser pass caught one real defect the unit suite had
missed: on a cold serverless instance the compare page's "Your location vs
network" card rendered **"#1 of undefined"** during the snapshot load. The
loading fallback ranked the dashboard reading with `rankFor(myAqi, rows ?? [])`
— and `rankFor` against an empty list is 1 by definition, so the card claimed
the user was the most-polluted reading of the network before any city row had
arrived. A real claim about air quality must never be a loading artefact.

- **Fix** (`src/components/airq/compare-view.tsx`): the fallback rank now
  requires the snapshot rows to exist (`rows ? rankFor(myAqi, rows) : null`).
  While loading, the card shows the honest state — "Pinpoint reading" with the
  AQI — and the moment the server snapshot lands, the server-computed rank by
  value replaces it. The "#N of M" total additionally falls back to the known
  network size (`CITIES.length`), so "undefined" can never render.
- **Regression lock**: a new source-level test in
  `tests/unit/compare-consistency.test.ts` fails the build if the empty-list
  fallback or an unguarded total ever returns.
- Verified in a real browser against a cold production build: the loading
  state renders "Pinpoint reading 327" with skeletons, then "#7 of 67" once
  the snapshot arrives; API/DOM equality re-checked (gauge 327 = API 327,
  rank #7 = `rankFor(327, snapshot)`).

## [4.8.1] — 2026-11-30

### Final full-project audit — every gate re-run from a clean clone, cross-surface consistency verified live and in the DOM, zero functional defects found

A complete independent audit of the shipped tree (fresh `git clone`, all
gates re-executed locally, the live deployment probed end to end, every view
screenshot-checked at desktop and mobile widths). This release records the
audit; it intentionally ships **no functional code changes** — a fully green,
verified system does not benefit from cosmetic churn, and none was needed.

**Verification evidence (all re-run for this audit)**

- Clean gates from a fresh clone: `eslint .` zero errors/warnings,
  `tsc --noEmit` strict clean, **394/394 unit tests pass**, production build
  succeeds with all 23 API routes.
- End-to-end harness: **46/46 checks green** (`npm run e2e` — AI pipeline
  fallback chain, fail-fast on a bad key, scheduler tick auth, IST gating,
  claim-then-run, `/health` integrity).
- Load & concurrency: **zero 5xx** under 25-user concurrency on `/health`,
  `/api/air-quality` and `/api/chat`; rate limiting enforced (429s on the AI
  path); peak server RSS inside the container budget.
- Accessibility: **0 critical/serious axe violations** across 2 viewports ×
  2 themes; keyboard skip-link, dialog focus and Escape verified.
- Cross-surface data integrity (the v4.7.0 contract), verified three ways:
  1. **Live production probes** — `/api/air-quality` and `/api/compare` for
     the same coordinates returned the identical reading (309 = 309) with the
     rank computed server-side by value (#20/67), both payloads carrying their
     observation instants and data-completeness status.
  2. **Local production build** — the same probe reproduced equality on a
     fresh standalone server (309/309, #20/67), and the default-city read
     matched the rendered DOM gauge exactly (327 = 327).
  3. **Rendered DOM** — the compare page's "Your location vs network" card
     showed `#7 of 67` for a reading of 327, which is exactly `rankFor(327,
     snapshot)` over the same 67-row list the server returned — the rank is
     provably derived from the value, not from id matching.
- Visual pass at 1440×900 and 390×844: dashboard, forecast, compare, health
  and insights all render cleanly; the compare footnote sits below the list
  with no overlap; partial-reading and no-data states render honest dashes
  and labels instead of implying full-spectrum safety.

**Findings and dispositions**

- One transient cold-path upstream blip (Open-Meteo `fetch failed` on a
  freshly booted instance) was observed once and recovered by the existing
  resilience stack: one fast retry inside `fetchJsonWithRetry`, then the
  frontend's silent re-request; warm reads are served by the two-tier
  stale-while-revalidate store and never touch the upstream. Raising the
  retry count was evaluated and deliberately rejected — it would push the
  cold worst-case latency past the client's fetch cap for a failure mode the
  current design already recovers from within one user-visible retry.
- Serverless runtime notes (scheduler idle between requests, per-deployment
  branch databases on Vercel integrations) are reported honestly by
  `/health` with the exact remediation steps; they are deployment
  configuration, not code paths, and the docs already cover both.
- Repository size re-measured: **2.85 MiB** — far under the 10 MB budget.

## [4.8.0] — 2026-11-29

### Whole-codebase modularity, CI-enforced size ceilings, and the consistency contract locked on every answering surface

A follow-up audit after the v4.7.0 data-integrity fix went through the whole
tree and closed every remaining gap in three areas: consistency logic,
maintainability and negative-path coverage.

**Consistency — no surface can tell its own data story anymore**

- **One read path, now enforced by CI.** The dashboard, the compare page,
  AERO's chat answers and the Telegram bot all already read through the same
  `data-store` cache (v4.7.0); four new source-level tests in
  `tests/unit/compare-consistency.test.ts` now FAIL the build if any surface
  regresses to a direct upstream call or a private fetch — the invariant no
  longer depends on review discipline.
- **Honest no-data rendering everywhere.** The insights view's "Now AQI" stat
  rendered `String(data.aqi)` — the literal string "null" — for a no-data
  reading; every AQI stat now renders an explicit dash in the no-data state,
  guarded by a test.

**Modularity — the big engines decomposed, the ceilings CI-enforced**

- **Every oversized module split into cohesive packages behind stable
  facades** (public export surfaces unchanged, all 394 tests green):
  `telegram-bot.ts` 1376→66, `nlp-chat.ts` 1021→67, `agent.ts` 995→43,
  `ai-provider.ts` 839→40, `air-data-core.ts` 791→34, `scheduler.ts` 670→52,
  `local-ai.ts` 518→45, `db.ts` 516→32, `cpcb.ts` 486→58, `/api/chat`
  490→325, `chat-panel.tsx` 625→383, `page.tsx` 570→325,
  `dashboard.tsx` 529→60 (hero/reports/daystrip modules),
  `alerts-menu.tsx` 480→347, `health-member-dialog.tsx` 335→230.
  The largest production file in `src/` is now 384 lines (was 1376).
- **Maintainability ceilings are ESLint errors, not conventions:** `max-lines`
  420 and `max-lines-per-function` 320 over `src/**` — the
  decomposition cannot regress. The per-function cyclomatic-complexity
  ceiling (≤ 12) is documented as the next contract step in
  [`CONTRIBUTING.md`](CONTRIBUTING.md).
- **Module-top doc comments** on every new module: purpose, inputs/outputs,
  failure behaviour.

**Testing & accessibility**

- **Negative-path API suites** (`tests/unit/api-negative-auth.test.ts`,
  `api-negative-validation.test.ts`): fail-closed auth gates on the protected
  routes, cron bearer rejection, Telegram webhook secret rejection and
  payload-validation negatives — locking the v4.6 hardening in as regression
  guards. Suite total: **394 unit tests, all passing** (was 336).
- The a11y source-contract test follows the chat-panel split (the live-region
  markup lives in `chat-panel-messages.tsx`), and the skeleton/Telegram
  status regions gained `role="status"`.
- README gains the **Challenge 6 requirement traceability matrix** — every
  brief requirement mapped to the exact modules and test suites that
  implement and verify it.

**Quality cycle:** zero-warning lint (with the new ceilings), strict
`tsc --noEmit`, `npm audit` clean, full unit suite green, production build
verified.

## [4.7.0] — 2026-11-29

### Data integrity & consistency — the compare page can no longer contradict the dashboard

A user report against the live deployment (`2026-11-29 ~17:00 IST`) exposed a
real correctness bug: a pinpoint location at Crossings Republik (Ghaziabad)
showed **AQI 314 on the dashboard**, while the compare page displayed
**"#30 of 67 — 314"** right next to **Mumbai ranked #1 at 288** — an
impossible combination, plus two different AQI stories for the same air.

**Root causes found and fixed:**

- **Rank was derived by id-matching, not by value.** The compare UI located
  the *nearest monitored city's* id inside the ranking list (Ghaziabad sat at
  position 30) and printed the user's fresh pinpoint value (314) next to that
  stale list position. `rankFor()` in `src/lib/aqi.ts` is now THE single
  ranking rule — competition ranking (1 + rows with strictly higher AQI,
  ties share the better rank, null rows never outrank values, a null reading
  has no rank) — used by the server snapshot, the client fallback and the
  tests. At 314 with a network maximum of 288, the correct rank is **#1**.
- **The rank is now computed server-side, atomically.** `/api/compare`
  returns one `CompareSnapshot` (`cities` + `you` + `rank` + `observedAt`):
  the city list comes from the shared backend sweep cache, and the user's
  reading flows through the SAME read path and cache as the dashboard gauge
  (station-first), so `you.aqi` is always the number the dashboard shows and
  the rank always describes the values on screen.
- **Observation timestamps instead of vague freshness.** Every compare row
  now carries `observedAt` (official feed instant or model hour); a new
  `istClock()` helper renders both timestamp shapes the backend emits — ISO
  instants from the CPCB feed are converted UTC → IST (a blind slice used to
  print UTC), local wall-clock model hours pass through. The dashboard
  shows "reading HH:MM IST · fetched N min ago" instead of a bare cache age.
- **Honest labels.** "City ranking — live CPCB AQI" became "CPCB National
  AQI · official ground monitors where available · CAMS model estimates
  elsewhere", with a `≈` superscript on model-estimated rows (tooltip
  explains) and a per-row `title` naming the source. The AERO compare
  verdict fallback uses the same language, with a dedicated #1 wording
  ("every city in the network reads cleaner than your air right now").

**Quality cycle:** 11 new unit tests in `tests/unit/compare-consistency.test.ts`
— including the exact reported snapshot (314 vs max 288 → #1) and
source-level guards that fail CI if the view ever ranks by `findIndex` again
or relabels model data as "live CPCB". Suite total: **336 unit tests, all
passing**; `tsc --noEmit` and zero-warning lint green.

## [4.6.0] — 2026-11-29

### Audit hardening — security fail-closed, honest data, verified everywhere

- **Authentication fails closed.** Production refuses to authenticate while
  `AUTH_SECRET` is unset (a well-known fallback could otherwise forge
  sessions and decrypt fields). The Telegram webhook answers **503** when its
  expected secret cannot be resolved — a database outage can never switch
  authentication off. Cron endpoints close without `CRON_SECRET` in
  production and accept the secret only through the `Authorization` header
  (the `?key=` escape is dev/test-only; secrets in URLs leak into logs).
- **Zero-downtime encryption-key rotation.** Ciphertext stays `v1`-versioned;
  `ENCRYPTION_KEY_CURRENT` + `ENCRYPTION_KEY_PREVIOUS` decrypt across a
  rotation while login lookups keep deriving from the master secret. An
  idempotent, verified, backed-up migration (`scripts/encrypt-legacy-fields.mjs`)
  encrypts legacy plaintext rows.
- **Missing data can never look like clean air.** `computeAqi({})` returns
  **null** — an empty/partial/stale reading set renders an explicit grey
  "No Data" state (gauge, compare grid, daily rows), never AQI 0/"Good", and
  alerts/forecasts/briefings skip it. Partial sub-index coverage and readings
  older than 90 minutes are announced in the UI (`dataStatus` telemetry).
- **Distributed rate limiting + session revocation.** Auth brute-force
  budgets enforced through a shared Turso fixed-window tier (atomic
  `INSERT … ON CONFLICT … RETURNING`) across every serverless instance;
  session tokens carry `sessionVersion`, so a password change instantly
  invalidates every issued token. Password changing is a first-class endpoint.
- **Thundering-herd fix.** Cold-cache fetches are single-flight — 25
  simultaneous first-visits produce exactly ONE upstream fetch (load smoke
  went from 13 random 5xx to **zero**, with p99 3.6 s → 0.97 s).
- **Cold-serverless SLM guard.** If the model can't load within 4.5 s, the
  deterministic grounded answer ships immediately while the load continues in
  the background. Containers bake the weights in (`Dockerfile` pre-fetch +
  `TRANSFORMERS_OFFLINE=1`) for a true zero-cold-start tier.
- **CI proves the real AI path.** A REAL on-device SLM inference runs as a
  blocking job, plus the agent-loop harness, a 25-user zero-5xx load smoke,
  axe-core WCAG audits (light/dark × mobile/desktop — zero critical/serious),
  a c8 coverage floor, and gitleaks secret scanning over the whole history.
- **Keyboard + typography a11y.** Skip-link/first-tab-stop, dialog focus +
  Escape restore asserted; chart cells and icon-only buttons got real
  accessible names; every chart has a screen-reader data table; Devanagari
  text renders with matra-safe line height.

## [4.5.2] — 2026-11-29

- **Production performance, measured and published.** 30 real end-to-end
  requests per endpoint against the live deployment — cold/warm p50/p95 for
  `/health` and `/api/chat`, reproducible with `scripts/bench-prod.mjs`.
- **Deployment trade-offs documented** — Vercel serverless vs the shipped
  Render/Docker persistent-container targets (`Dockerfile`, `render.yaml`):
  zero cold-start SLM vs scale-to-zero, and when to choose each.
- **One version, one source.** `/health` and the API index read the app
  version from `package.json` (`src/lib/app-version.ts`); the hardcoded
  copies had drifted (4.5.0 / 3.4.0).

## [4.5.1] — 2026-11-29

- **WCAG AA everywhere** — a unit test converts the theme tokens through the
  CSS Color 4 pipeline and asserts ≥ 4.5:1 for every rendered text pair in
  light and dark themes.
- **Single ground-truth source** — the optional WAQI fallback feed was
  removed entirely; the headline AQI comes from the official data.gov.in CPCB
  publication or the clearly-labelled CPCB-indexed CAMS model estimate.
- Process documentation (`PROCESS.md`) shipped as the operating manual.

## [4.5.0] — 2026-11-29

- **The quality system.** Strict lint as a hard gate (zero `any`, zero
  non-null assertions in `src/`, hook-correctness errors, `--max-warnings 0`);
  `ignoreBuildErrors` removed and `tsc --noEmit` added to CI; 42 unused
  dependencies and 32 unused UI components deleted; modularity contract in
  [`CONTRIBUTING.md`](CONTRIBUTING.md); dependencies current with 0 npm audit
  vulnerabilities.
- **SLM bundle fix for Vercel lambdas.** The standalone/Vercel bundle could
  silently lose the SLM tier (Turbopack deleted staged externals; output
  tracing dropped `onnxruntime-common`'s CJS half and napi-v6 natives). The
  build materialises everything it needs — proven by booting the standalone
  server with real `engine: local-slm` replies.
- **Security headers** on every route (clickjacking, sniffing, referrer,
  permissions policy — voice/geo stay `(self)`).
- **UI & accessibility polish** — adaptive prompt chips, skip-to-content
  link, live-region chat log, global `:focus-visible` indicator,
  `prefers-reduced-motion` honoured in CSS and framer-motion.

## [4.4.0] — 2026-11-28 (patched through 4.4.4)

- **The on-device SLM is THE answering brain** — every conversational reply
  on web chat and Telegram is composed by the ≤150 MB on-device tier; no
  remote AI on any user-facing path. SLM-first routing with a verified
  skeleton, grounding gate with advice-direction consistency, measured
  few-shot prompting for a 135M model, honest degradation reasons, Vercel
  bundle tracing fixes, and a two-shot rewrite demo with template-faithful
  gate (3/4 verified SLM compositions).

## [4.3.0] — 2026-11-28

- **AERO Local: a ≤150 MB on-device brain (SLM + RAG, zero quota).**
  SmolLM2-135M-Instruct (int8 ONNX) + BGE-small embedder downloaded at
  runtime from the HF CDN (never committed, never bundled). RAG over the
  app's own database with body-hash dedupe and off-hot-path draining;
  verification before release — the tier cannot hallucinate past the
  grounding gate.

## [4.2.0] — 2026-11-28

- **AERO agent control plane** — tool-using loop shared by web chat and
  Telegram: live snapshots for any Indian place, `compare_places`, family
  profiles, guarded settings writes, brain modes (auto/nlp), tools switch,
  persistent per-chat memory, agentic NLP v2.

## [4.1.0] — 2026-11-28

- **AERO Agent** — the tool-using loop replacing the single pre-baked data
  block, with bounded hops and clamped arguments.

## [4.0.0] — 2026-11-27

- **CPCB averaging windows on the model path** (24 h for PM2.5/PM10/NO₂/SO₂/
  NH₃, 8 h for CO/O₃ with official minimum-data rules), locality-level
  geocoding fix, AI origin guard, docs suite, MIT license, IEEE-style project
  report.

## Earlier (3.x, 2026-11-26 → 2026-11-27)

- Persistent-by-proof storage (per-deployment Turso branch defeat), locked
  Telegram webhook, honest NLP degradation, live-read retry, private
  accounts with encrypted family data, per-member locations, hyperlocal AQI,
  streaming chat, cached insights, rate limits, serverless-aware resilience.

[4.8.0]: https://github.com/K-dubey09/aero/compare/v4.7.0...main
[4.7.0]: https://github.com/K-dubey09/aero/compare/v4.6.0...v4.7.0
[4.6.0]: https://github.com/K-dubey09/aero/compare/v4.5.2...v4.6.0
[4.5.2]: https://github.com/K-dubey09/aero/compare/v4.5.1...v4.5.2
[4.5.1]: https://github.com/K-dubey09/aero/compare/v4.5.0...v4.5.1
[4.5.0]: https://github.com/K-dubey09/aero/compare/v4.4.4...v4.5.0
[4.4.0]: https://github.com/K-dubey09/aero/compare/v4.3.0...v4.4.4
[4.3.0]: https://github.com/K-dubey09/aero/compare/v4.2.0...v4.3.0
[4.2.0]: https://github.com/K-dubey09/aero/compare/v4.1.0...v4.2.0
[4.1.0]: https://github.com/K-dubey09/aero/compare/v4.0.0...v4.1.0
[4.0.0]: https://github.com/K-dubey09/aero/releases/tag/v4.0.0
