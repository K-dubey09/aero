# AeroGuard AI — Architecture

> Written from the code, for the code. Every module named here exists at the
> path shown; every flow described is the one the running app performs.
> Last verified against **1.0.1** (see `src/lib/app-version.ts`, which reads
> `package.json` — the single source of truth).

AeroGuard is a Next.js 16 (App Router) application: a React 19 front end, a
set of serverless API routes, a Prisma/libSQL persistence layer, a three-tier
pre-calculated data plane, an on-device small language model (SLM) with a
triggered RAG pipeline, a deterministic NLP engine, and a Telegram bot that
shares the same brain and the same data plane as the web app. One repository,
one branch (`main`), one deployment target (Vercel, `bom1` region) with a
Docker/Render fallback that reuses the exact same code paths.

```
                ┌──────────────────────── Frontend (React 19, PWA) ────────────────────────┐
                │  page.tsx (state owner) → page-main → Dashboard / Compare / Forecast /  │
                │  Health / Insights views · ChatPanel · Alerts · Auth · Share            │
                └───────────────┬─────────────────────────────────────────────────────────┘
                                │ fetch (place params · refresh=1|hard · chat SSE · family CRUD)
┌───────────────────────────────▼─────────────────────────────────────────────────────────┐
│ API routes (src/app/api/**, all force-dynamic)                                          │
│   air-quality · compare · geocode · locations · family · briefing · ai-insights ·       │
│   ai-status · chat (SSE) · alerts · channels · settings · telegram/webhook+link ·       │
│   cron/{tick,prefetch,refresh-aqi,weekly-digest} · auth/{register,login,logout,me,pw} · │
│   asr · health                                                                          │
└───────┬──────────────────────────────┬───────────────────────────────┬──────────────────┘
        │                              │                               │
┌───────▼──────────┐        ┌──────────▼───────────┐        ┌──────────▼──────────────┐
│ DATA PLANE       │        │ AI STACK             │        │ SCHEDULER / JOBS        │
│ data-store.ts    │        │ chat/smart-fallback  │        │ scheduler/{jobs,clock,  │
│ kv-cache.ts      │        │ nlp-chat + nlp/*     │        │ tick,runners}           │
│ redis.ts (L2)    │        │ local-brain + SLM    │        │ refresher.ts (long-run) │
│ db/* (L3 Prisma) │        │ rag.ts + rag-core.ts │        │ cron-auth.ts            │
│ data-delta.ts    │        │ guardrails.ts        │        │ alerts.ts · weekly-     │
└───────┬──────────┘        │ agent/* (tools,loop) │        │ digest.ts · messaging   │
        │                    │ ai/* (provider)      │        └──────────┬──────────────┘
        │                    └──────────┬───────────┘                   │
┌───────▼──────────────────────────────▼───────────────────────────────▼──────────────┐
│ Upstream: data.gov.in CPCB CAAQMS feed · Open-Meteo (CAMS air + weather) · OSM      │
│ Nominatim · Telegram Bot API · (optional) Google Gemini API                         │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

## 1. The data plane — pre-calculated, three tiers, DB-first writes

**Modules:** `src/lib/data-store.ts`, `src/lib/kv-cache.ts`, `src/lib/redis.ts`,
`src/lib/data-delta.ts`, `src/lib/db/*`, `src/lib/air-data/*`,
`src/lib/cpcb-server.ts`, `src/lib/air-station.ts`.

Every public read (air quality, city comparison, geocoding) goes through the
three-tier engine in `kv-cache.ts`:

| Tier | Store | Scope | Latency |
| --- | --- | --- | --- |
| L1 | process memory (`memoryStore`) | per serverless instance | ~0 ms |
| L2 | Upstash Redis REST (`aero:cache:*`) | deployment-wide, survives cold starts | ~1–2 ms |
| L3 | Prisma DataCache table (Turso/libSQL) | permanent source of truth | network RTT |

Read behaviour (`kvServe`): fresh L1/L2/L3 hit → answered instantly; stale but
usable → answered instantly while a background refresh is scheduled (SWR,
`after()` keeps the serverless function alive); cold → the ONE path that waits
on the upstream, deduplicated through a single-flight map so 25 simultaneous
first-visits produce exactly one upstream fetch. Hits promote upward (an L3 hit
warms Redis and memory), so one instance's fetch pre-warms every other
instance and every cold start.

Write behaviour (`kvRefresh` and the cold path) — the **DB-first order**:
memory → **database (delta upsert) → Redis**. The delta upsert
(`data-delta.ts`, hash-guarded) touches the row only when the payload actually
changed, and is the moment the "new AQI data entered" RAG trigger fires.
Readers are never blocked in the DB-to-Redis window — fresh cache copies or
the already-updated database answer them.

**Freshness policy (the 10–20 minute cycle):** AQI/compare snapshots are fresh
for 10 min (`TTL_AIR`), Redis retains them 15 min, the frontend re-asks every
10 min (`REFRESH_MS`), the built-in scheduler heartbeat refreshes hot keys
every 12 min (`scheduler/jobs.ts: aqi-refresh`), and the cron prefetch warms
the network daily. No stretch between two fetch → compute → DB → Redis cycles
exceeds 15–20 minutes in a live deployment.

**Upstream cadence (why the cycle looks like this):** the refresh period is
deliberately aligned with what the upstream actually publishes. Open-Meteo's
global forecast models run roughly every 6 hours, its high-resolution regional
models every 1–3 hours, and CAMS — the air-quality source behind every model
estimate here — publishes hourly output; standard forecast fields are hourly
and NOT a live 10–30 minute stream (only the satellite radiation API offers
10-/15-/30-minute intervals, which this app does not need). Consequences the
engine relies on:

- A 12-minute heartbeat that re-pulls hourly data is intentionally cheap: most
  pulls return the same model run, the SHA-256 delta upsert writes NOTHING to
  the database, and only the envelope timestamp moves. The upstream sees one
  polite request per place per cycle — never a stampede.
- The 10-minute fresh window is a *serve* decision, not a *fetch* decision:
  data can be 10–60 minutes old (one model run) and still be the newest thing
  the upstream has. The `updatedAt`/`localTime` fields disclose the reading
  hour; two dashboard loads an hour apart legitimately differ by one CAMS run
  (e.g. 314 → 315 for the same place) — that is the model improving, not two
  surfaces disagreeing.
- A Hard Refresh re-pulls the newest run immediately, but "newest" is bounded
  by the model schedule: if the last run was 20 minutes ago, hard refresh
  returns that run (possibly with values identical to the previous hour).
  Cross-page consistency is guaranteed instead by the single shared cache key
  and the one-methodology rule — every surface reads the same stored snapshot
  for the same coordinate, never a second calculation path.

**Refresh semantics (deliberately asymmetric):**

- `refresh=1` (frontend *Refresh*) → the backend answers from its store and
  schedules a background revalidation; the upstream is never touched inline.
- `refresh=hard` (frontend *Hard Refresh*) → the ONLY awaited upstream path:
  fetch → compute → delta-write DB → overwrite Redis → answer with the fresh
  snapshot. Rate-guarded to one upstream pull per place per 30 s.
- **User data never follows this path.** Family, saved places and agent
  settings live under `user-cache.ts` (`aero:u:*`, 24 h retention): the DB is
  the source of truth, rows are written only by user mutations (DB + Redis
  together), reads fall back Redis → DB, and a hard refresh of user data
  re-reads the DATABASE (never the web, never a write).

**Edge tier (v4.11):** the plain GET responses of `/api/air-quality`,
`/api/compare` and `/api/geocode` carry `Cache-Control: public, s-maxage=…,
stale-while-revalidate=…` — the payloads are public, place-derived and
session-free, so the CDN serves repeat loads of the same place in milliseconds
across every instance and every cold start, with or without Redis. Refresh
modes are `no-store`: they must always reach the function.

**CPCB ground-truth ingestion:** `cpcb-server.ts` reads the official CPCB
CAAQMS publication on data.gov.in (keyless by default), city-scoped and paged,
with dual auth styles, a 15 min TTL, stale-serve for 6 h, and (v4.11) a
**negative cache** — when the gateway is unreachable, one failure is remembered
for 10 min so cold fetches skip the doomed timeout chain and fall straight to
the labelled CAMS model estimate. Where a monitor covers the point
(`air-station.ts`, pinned within 25 km by geocoded station coordinates), the
headline AQI comes from the real sensor through the official CPCB breakpoint
engine; otherwise the CAMS model path applies the official CPCB averaging
windows (24 h / 8 h with minimum-data rules). Every payload carries its
`aqiBasis` provenance object.

## 2. The AI stack — deterministic first, verified SLM second, remote last

**Modules:** `src/lib/chat/*`, `src/lib/nlp-chat.ts` + `src/lib/nlp/*`,
`src/lib/local-brain.ts`, `src/lib/local-ai/*`, `src/lib/rag.ts` +
`src/lib/rag-core.ts`, `src/lib/agent/*`, `src/lib/ai/*`, `src/lib/gemini.ts`,
`src/lib/ai-store.ts`, `src/lib/ai-cache.ts`, `src/lib/guardrails.ts`.

The default answering brain (web chat AND Telegram) is the local tier:

1. **Deterministic harness** — language detection (English/Hindi/Hinglish),
   intent classification (30+ intents), context grounding; ambiguous settings
   requests execute the deterministic tool bridge (`nlpToolPlan`) against the
   SAME executors the agent loop uses. 0 ms, 0 quota, never hallucinates.
2. **The on-device SLM tier** (`local-brain.ts` → `local-ai/runtime.ts`) —
   SmolLM2-135M-Instruct (int8 ONNX) + BGE-small-en-v1.5 (384-dim int8)
   embedder, downloaded from the HF CDN on first use and cached in `/tmp`
   (or pre-fetched into the image, see the Dockerfile). Open-ended asks are
   REWRITES of a verified deterministic skeleton (the NLP template or the
   composed facts), few-shot prompted; the output ships ONLY after the
   grounding gate (`validateLocalAnswer`, `groundedEnough`, `adviceConsistent`)
   — no invented numbers, ≥30% grounded wording, advice direction preserved
   (including negation checks). Failure of any gate degrades to the verified
   skeleton, never to unverified text. The tier NEVER answers worse than the
   deterministic engine.
3. **The legacy remote agent** — reachable only when an operator disables the
   SLM tier via `AERO_LOCAL_SLM=off`; user-facing brain modes are `auto` and
   `nlp` only (`user-settings.ts` migrates the retired `gemini` mode to
   `auto`). The Gemini/OpenAI-compatible provider (`ai/*`) powers briefings'
   optional warm-up, ASR and the operator-off path; without any provider the
   app is fully functional — that is the Gemini-optional design.

**RAG — built from our own database, updated incrementally:**
`rag.ts` queues chunks on trigger, never on a timer alone: a persisted AI
answer (`ai-store.writeAiEntry`), a FRESH air snapshot whose payload hash
changed (`data-store.put`), or a family roster mutation (v4.11). The scheduler
tick drains up to 8 pending chunks per pass (bounded, off the request path),
re-embeds anything below `EMBED_VERSION`, seeds the static CPCB/WHO knowledge
chunks once, and purges beyond the caps. Change detection is a stable body
hash — unchanged data costs literally zero embeddings, so the vector store
updates exactly when the underlying data does.

**Privacy — per-user vector clusters with owner-scoped retrieval (v4.11):**

- `family-note` chunks are PRIVATE kind rows: scope `user:<uid>`, one per
  member, refreshed from the server-side family CRUD route (never from
  client-supplied context). The stored body is
  `<de-identified embed lead> • <AES-256-GCM ciphertext of the member context
  line>`; the NAME never enters an embedding (`guardrails.memberEmbeddingText`
  builds the name-free vector text), and the plaintext is decrypted only at
  retrieval time, only for the matching owner.
- Retrieval (`ragRetrieve`) hard-filters private kinds by owner scope in SQL
  (`AND (kind <> 'family-note' OR scope = ?)`) AND again in the pure ranker
  (`rankRows` drops private rows whose scope ≠ `ownerScope`). With no owner
  scope (guests) private rows are excluded unconditionally.
- Answers that were personalised with family data are persisted with
  `ownerUid` (`writeAiEntry`) so their `ai-answer` chunks are owner-scoped too;
  the web chat's first-turn cache key carries a per-account dimension, and
  health insights (whose text contains member names) persist owner-scoped.
  A personalised answer can never be served to — or embedded for — another
  account.
- Family clusters are exempt from the volatile age-out and the store cap;
  they live exactly as long as their member rows do (`deleteFamilyNotes`).

**Guard rails (`guardrails.ts`) — four layers, pure and unit-tested:**

1. **INPUT GUARD** `sanitizeUserInput` — every user message (web + Telegram)
   is stripped of control characters, fake chat-role turns and injection
   phrasing (instruction overrides, system-prompt extraction, role
   impersonation, cross-user data grabs) before any prompt is built; flagged
   events are logged server-side.
2. **CONTENT GUARD** `sanitizeContextText` — stored/fetched text (RAG bodies,
   tool results, history) is neutralised before it enters a prompt: indirect
   prompt injection planted in a persisted answer cannot speak as the system.
   Applied in `local-brain.ts` and to every agent tool result
   (`agent/tools.ts: compactResult`).
3. **SCOPE GUARD** — the retrieval layer above: private chunks never cross
   accounts, structurally. The worst an injected question can achieve is to
   influence the ATTACKER'S OWN reply.
4. **OUTPUT GUARD** `scrubCrossUserLeak` — composed answers are scanned for
   cross-user identifiers (`user:*` scopes, `aero:u:*`/`aero:cache:*` keys)
   before leaving the server, on both surfaces.

## 3. Persistence, auth and secrets

**Modules:** `src/lib/db/resolve.ts`, `src/lib/db/client.ts`, `src/lib/db/schema.ts`,
`src/lib/auth.ts`, `src/lib/crypto.ts`, `src/lib/user-cache.ts`,
`src/lib/user-settings.ts`, `src/lib/rate-limit.ts`, `src/lib/origin-guard.ts`.

- **Storage resolution** (`db/resolve.ts`): a hosted libSQL/Turso database
  always wins; `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` are the ONLY
  credential pair (the legacy aliases were retired in v4.10 so a deployment
  can never resolve a stale pair). On serverless without a hosted database the
  client falls back to an ephemeral `/tmp` file, loudly logged and reported by
  `/health` as `file-ephemeral`. A `dpl-*` host triggers the
  per-deployment-branch warning (data wiped on every redeploy) with the exact
  fix in the message and in `/health`.
- **Schema bootstrap** (`db/schema.ts`): idempotent CREATE TABLE / in-place
  upgrades on first use — `User`, `FamilyMember`, `SavedLocation`, `TelegramChat`,
  `DataCache` (KV + rate-limit windows + CPCB feed cache), `AiCache`, `RagChunk`,
  `Setting`.
- **Personal data at rest**: family names, conditions, outdoor habits, member
  location labels, emails and per-account channel targets are AES-256-GCM
  encrypted (`crypto.ts`) with keys derived from `AUTH_SECRET`; Redis only ever
  holds ciphertext rows (decryption happens per request at the route).
  `ENCRYPTION_KEY_CURRENT`/`_PREVIOUS` support zero-downtime rotation.
- **Auth**: stateless HMAC-SHA256 signed session cookies with a per-account
  session version (password change = instant revocation everywhere); scrypt
  password hashing with per-user salts, computed asynchronously. Production
  without `AUTH_SECRET` is fail-closed: every auth entry point refuses.
- **Canonical env names** (v4.11): `AUTH_SECRET`, `CRON_SECRET`,
  `GEMINI_API_KEY`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`,
  `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` — each is the single
  name the code reads, matching the Vercel dashboard exactly
  (`scripts/verify-env.mjs` enforces the code ↔ `.env.example` parity in CI).
- **Rate limiting**: in-memory fixed windows + an atomic shared window store
  through the database (`INSERT … ON CONFLICT … RETURNING`), plus the optional
  Upstash tier — deployment-wide enforcement across serverless instances.

## 3a. Database schema and the update policy — everything the DB holds

**Modules:** `src/lib/db/schema.ts` (idempotent DDL), plus the writers listed
per table. Eleven tables; `ensureSchema()` creates/upgrades all of them on
first use, in place, on every deployment (Turso and local file alike).

| Table | What it holds | Who writes it, and when |
| --- | --- | --- |
| `User` | accounts: email, scrypt password hash, `sessionVersion` | register / password change / logout-bump ONLY (user mutations) |
| `FamilyMember` | per-account roster; name, conditions, outdoor habits, member location label are AES-256-GCM ciphertext | family CRUD ONLY (user mutations) — each change also refreshes the owner's `family-note` RAG chunk |
| `SavedLocation` | per-account saved places (label encrypted) | "save place" actions ONLY |
| `TelegramChat` | bot chats: alerts on/off, threshold, home area, linked `userId` | bot activity (chat upsert) + explicit `/alerts`, `/threshold`, `/location`, `/link` commands |
| `TelegramLink` | one-time link codes between a web account and a chat | "Connect Telegram" flow ONLY |
| `DataCache` | the L3 KV plane: air snapshots (`data:aq:*`), compare grids (`data:cmp:*`), geocode (`data:geo:*`), CPCB per-city feeds (`cpcb:city:*` + `:neg` markers), rate-limit windows (`aero:rl:*`), agent memory, dedupe markers, job state mirrors | the three-tier engine on every refresh (hard refresh, scheduler aqi-refresh every 12 min, cron prefetch, SWR background revalidate) — **delta upserts only**: the hash-guarded statement touches a row solely when the payload actually changed |
| `AiCache` | persisted AI output (chat first-turn answers, briefings, insights) with `degraded`/`model` metadata | writeAiEntry after a fresh generation; cache hits never write |
| `RagChunk` | the vector store: kind (`knowledge`, `aqi-brief`, `briefing`, `insight`, `ai-answer`, `family-note`), scope (public place slug or `user:<uid>`), body, SHA-style bodyHash, base64 Float32 384-dim embedding, `embVersion` | triggered queueing (fresh-changed air snapshots, persisted AI answers, family mutations) + `ragTick` embedding (bounded batch per scheduler tick, re-embed on version bump, purge beyond caps) |
| `Setting` | app settings: scheduler job state (`sched:job:*`), Telegram webhook secret/registration markers | the scheduler and webhook self-registration |
| `PushSubscription` | per-device PWA web-push endpoints | subscription changes from the alerts menu |
| `AlertLog` | alert audit trail (who was warned, when, why) | alert evaluation |

**The air-data update policy (how the DB stays current with Meteo/CPCB):**

1. The scheduler's `aqi-refresh` job runs every **12 minutes** (bounded by the
   10–15 min freshness policy). It refreshes the hot keys: recently served
   place snapshots, the monitored-city slice, member locations, and the
   compare grid — each through `kvRefresh`: fetch Open-Meteo (CAMS) + CPCB
   feed → compute → **delta-upsert into `DataCache` (DB FIRST) → overwrite
   Redis → done**. Unchanged air costs zero DB writes; a real change fires the
   RAG re-embed trigger.
2. `vercel.json` cron `/api/cron/prefetch` (06:00 IST daily) warms every
   monitored city + member locations through the same path, then the compare
   grid, then AI briefing/verdict warm-ups.
3. User reads are stale-while-revalidate: a stale copy answers instantly while
   the same refresh path runs in the background via `after()`.
4. **Hard Refresh** re-pulls the upstream immediately (rate-guarded to one
   pull per place per 30 s) and lands the fresh snapshot in the same DB-first
   order. Between two automatic cycles the gap never exceeds 15–20 minutes.

**The RAG store policy (`RagChunk`, the "clustered vector DB"):**

- Public kinds (`knowledge`, `aqi-brief`, `briefing`, `insight`) carry a
  place/empty scope and are retrievable for any asker. The static `knowledge`
  seed is 21 chunks covering every scenario family (scale bands, WHO limits,
  masks and fit, PM2.5 physiology, indoor tips + cooking, daily rhythm +
  night peak, ozone, sources, pregnancy, asthma action, children/school,
  seniors, exercise planning, purifiers, winter episodes, monsoon/summer,
  commutes, model-vs-monitor uncertainty).
- Private kinds (`family-note` — and any persisted AI answer personalised
  with family data) carry scope `user:<uid>` and are owner-filtered twice
  (SQL + ranker). Family-note bodies are `de-identified embed text • AES-256-GCM
  ciphertext-of-context`; the name never enters an embedding.
- Volatile kinds age out after 10 days; the store caps at 2000 rows (oldest
  purged); private clusters are exempt from both and live exactly as long as
  their member rows.
- `embVersion` bumps re-embed lazily: a model/dtype/framing change is a data
  migration, never a silent mismatch.

## 4. Scheduler and the 15–20 minute cycle

**Modules:** `src/lib/scheduler/{jobs,clock,tick,runners}.ts`,
`src/lib/refresher.ts`, `src/lib/cron-auth.ts`, `src/lib/instrumentation.ts`,
`src/app/api/cron/*`, `vercel.json`.

The scheduler is built into the app and driven by ONE external ping: any
uptime pinger hitting `/health` (public, every ping throttles to one tick per
55 s) or `/api/cron/tick` (Bearer `CRON_SECRET`) advances the job machine. Job
state persists in the `Setting` table; `jobDue` decides from the IST clock,
per-job IST windows, period keys and cooldowns:

| Job | Cadence | What it does |
| --- | --- | --- |
| `aqi-refresh` | every 12 min | backend AQI heartbeat + family alerts |
| `ai-briefings` | ≥2.5 h, peak windows only | pre-peak briefing warm |
| `ai-verdicts` | ≥2.5 h, peak windows only | compare-page verdict warm |
| `weekly-digest` | Sunday ≥09:00 IST | per-member weekly exposure digest |
| `telegram-alerts` | hourly pass | threshold + predictive alerts |

`vercel.json` keeps two UTC-scheduled Vercel Cron backups (daily prefetch
06:00 IST, Sunday digest 09:00 IST) signed with `CRON_SECRET` automatically.
On long-running hosts (Docker/Render) `refresher.ts` re-fetches hot keys every
12 min with staggered, capped concurrency. The deployment region is pinned to
`bom1` (Mumbai) — same metro as the ap-south-1 Turso database and the users,
which removes the cross-ocean database RTT that dominated latency before
v4.11.

## 5. Telegram — the same brain on a second surface

**Modules:** `src/lib/telegram/*` (webhook, pipeline, chat-state, commands,
answer, snapshot, alerts, linking, format, codes, place), `src/lib/messaging.ts`.

The webhook (`/api/telegram/webhook`, secret-checked via
`TELEGRAM_WEBHOOK_SECRET` or locked to the production origin) dedupes updates
by `update_id` in the DataCache, upserts the chat row, loads the control plane
(brain mode + tools permission), then answers: slash commands → (operator-off
path) agent loop → deterministic tool bridge → grounded NLP/SLM answer. Chats
can LINK to a web account (`telegram/link` + linking codes): the linked
`userId` makes the subject identical to the web session — the same family
scoping, the same owner-scoped RAG retrieval, the same guard rails, the same
settings. Unlinked chats get public data only; `family_profiles` on any
surface is scoped by the subject's own `userId` and returns an honest
"no account linked" note otherwise.

## 6. Frontend

**Modules:** `src/app/page.tsx` (state owner) + `page-header/page-main/page-footer/page-helpers`,
`src/components/airq/*`, `src/lib/airq-client.ts`, `src/lib/auth-client.ts`,
`src/lib/push-client.ts`, `src/hooks/*`.

The page owns all client state (location, live data, session, family roster,
alert config) and three data paths: initial load (timeout-capped fetch with
one silent retry), soft refresh (backend store + background revalidation), and
hard refresh (upstream re-pull + DB/Redis update, shown with an honest fallback
note if the upstream blips). Views render from the same payload: dashboard
gauge + day strip + reports, forecast charts (Recharts), compare (server-side
rank by value through the shared `rankFor`), health (per-member risk +
activities + member dialogs), insights (cached NLP suggestions). The chat panel
streams SSE with a typewriter release, shows the answering engine honestly
(meta/done events), and voices input through `/api/asr`. Accessibility is
enforced by CI (axe-core WCAG A/AA across light/dark × mobile/desktop,
keyboard checks).

## 7. Deployment topology

- **Vercel (primary)**: `regions: ["bom1"]`, two backup crons, env vars
  `AUTH_SECRET` + `CRON_SECRET` (+ optional `GEMINI_API_KEY`; Turso/Upstash
  pairs enable the shared tiers). The Turso integration must point PRODUCTION
  at the MAIN database — a `dpl-*` branch host in `/health.dbTarget` means
  data will be wiped on redeploys; the warning and the exact fix are printed
  there.
- **Docker/Render (fallback)**: same code, `output: standalone`, the built-in
  refresher replaces the serverless tick, `TRANSFORMERS_OFFLINE=1` +
  pre-fetched models remove the cold download.
- **CI** (`.github/workflows/ci.yml`): lint zero-warnings → typecheck → env
  parity → dependency audits → unit suite + coverage floor (Node 22 & 24) →
  production build + E2E integrity harness + agent-loop harness + load smoke →
  real SLM inference smoke → axe-core accessibility audit → gitleaks. No
  `continue-on-error` anywhere.

## 8. Invariants worth knowing before changing anything

1. **The database commits before the cache** on every refresh path. Do not
   reorder `kvRefresh`'s writes.
2. **Hard refresh of air data is the only awaited upstream path**; hard
   refresh of user data re-reads the DB and never writes it. Reads and page
   reloads must never mutate the user plane.
3. **Private RAG chunks are owner-scoped twice** (SQL + ranker) and their
   bodies are ciphertext at rest. Any new chunk kind that can carry personal
   data MUST join `PRIVATE_KINDS` with a `user:<uid>` scope.
4. **Every user-authored string is sanitised before a prompt is built**; every
   stored string is sanitised before it enters a prompt; every composed answer
   is scrubbed before it leaves. New AI entry points must call the same three
   guards.
5. **One AQI methodology on every surface** — the compare grid computes model
   rows through the same CPCB windowed basis as the dashboard gauge, and ranks
   by value through the shared `rankFor`.
6. **`scripts/verify-env.mjs` is a CI gate**: any new `process.env.X` must be
   documented in `.env.example` (or allowlisted as platform-injected).
7. **Repo size stays under 10 MB**; no production file exceeds the CI size
   ceilings — keep new modules small and single-purpose.
