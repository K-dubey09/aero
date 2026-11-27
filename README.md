# AeroGuard AI — Air Quality Command Center

**Hack2skill PromptWars · Main Challenge 06: Urban Air Quality Assistant · v3.4**

AeroGuard AI is a mission-control style air-quality copilot for India. It turns live
atmospheric model data (Open-Meteo CAMS) into CPCB-scale AQI, advanced analytics,
AI mission briefings, a family health shield with per-member PWA push alerts,
activity planning and a voice-enabled assistant — for **any city, district or
locality in India**, down to exact GPS coordinates.

Everything is served **from the backend's own database**: users never wait on
upstream APIs, upstream keys are never exhausted by traffic, and AI output is
generated once and reused until the underlying data changes.

---

## What's new in v3.6 — data.gov.in transport hardened + queryable Telegram bot + phone-perfect UI

- **The ground-truth source now works with zero setup.** The station-first
  pipeline reads **CPCB's own CAAQMS real-time publication on data.gov.in**
  (the resource CPCB itself maintains — the same numbers Sameer/aqi.in-style
  dashboards re-read). No signup needed: it uses data.gov.in's documented
  public sample key and the whole feed is cached 15 minutes per deployment
  (memory + Turso DataCache). Register your own free `DATA_GOV_IN_API_KEY`
  for higher limits; the WAQI token feed remains as an optional secondary
  source for points data.gov.in does not cover.
- **The data.gov.in transport is production-hardened (v3.6.1).** Three gateway
  realities are now handled: (1) auth — the request carries BOTH the classic
  `api-key` query param AND the new `Authorization: Bearer` header, whichever
  gateway generation answers accepts it; (2) per-request page caps — the feed
  is queried **filtered by city and paged through `offset`** until its own
  `total` is covered, so the sample key's ~10-records-per-call cap can no
  longer hide Ghaziabad from the feed; (3) gateway outages — the last-good
  per-city snapshot is served stale for up to 6 h instead of dropping the
  user to the model grid. Monitor pinning with real coordinates (Nominatim,
  persisted) picks the nearest monitor within 25 km; beyond that the official
  city average applies. The compare page runs on city-scoped ground feeds too.
- **AERO on Telegram is now a full assistant.** With `TELEGRAM_BOT_TOKEN` set,
  the bot answers plain-language questions in chat ("aqi in Ghaziabad",
  "kya mask pehnu", "forecast for tomorrow") through the same Gemini + NLP
  pipeline as the in-app copilot, manages notifications from the chat itself
  (`/alerts on|off`, `/threshold <n>`, `/location <place>`, `/digest`), and
  receives the scheduler's threshold + predictive (~2 h crossing) alerts and
  the Sunday weekly digest. The webhook self-registers and self-heals daily —
  the first `/health` ping after deploy activates the bot.
- **Phone-perfect layout.** The dashboard gauge card carried a hard 320 px
  `min-width` — on ≤360 px screens that pushed the page sideways, got clipped
  or triggered zoom-out. The gauge is now a fluid viewBox SVG, the header
  collapses its secondary buttons into an overflow menu on phones, and every
  popover clamps to the viewport. No horizontal scroll, nothing cut off.
- Quality gates: **187 unit tests** (`npm test`), production build green,
  E2E verified against a mock CPCB feed (monitor pinning → official NAQI →
  compare overlay), live Turso write/read roundtrip verified (including the
  new TelegramChat table), webhook endpoints exercised locally.

## What's new in v3.5 — station-first CPCB AQI (the 360 vs 572 fix)

- **Real monitors for the headline number** — the dashboard's AQI now comes from
  the nearest **CPCB/SPCB ground station** wherever one covers the point (free
  WAQI feed, token = 2-minute signup at aqicn.org/api). Raw concentrations are
  re-indexed on the official CPCB breakpoints; WAQI's own US-EPA number is
  ignored. Why: the CAMS satellite model read **PM2.5 184 µg/m³ (AQI 349)** at
  Crossing Republik while the real station measured ~3× that — the exact reason
  the app said **360**, aqi.in said **572** (same monitors, extrapolated past
  the official 500 cap) and a weather app said **240** (US EPA scale, 24-h
  city-wide average) for the same hour. With no token configured the app falls
  back to the model and says so.
- **Source chip + "why numbers differ" tooltip** on the gauge — states which
  source fed the headline (CPCB monitor · <station name> vs CAMS model
  estimate), the scale in use, and the three bullets above, so the app can
  never silently disagree with another platform again.
- **Beyond-index honesty** — CPCB's National AQI is officially 0-500. When a
  station's raw reading exceeds the top breakpoints the index is shown capped
  at 500 (Severe) with a raw-concentration note, instead of inventing 572.
- **`/api/health`** now reports the station-feed + channel readiness next to
  DB driver/latency and AI provider — one glance tells you exactly what the
  deployment is serving.

## What's new in v3.4 — zero-minutes ops: built-in IST scheduler, /health, Turso-integration aliases

- **The scheduler lives inside the app now** (`src/lib/scheduler.ts`) — every
  background job is gated by Indian wall-clock (UTC+05:30) and the calendar:
  `aqi-refresh` every 12 min (recent places + a rotating 15-city slice + member
  locations + threshold/predictive alert evaluation), `ai-briefings` and
  `ai-verdicts` only inside the pollution-peak windows **05:30-10:30 &
  16:00-21:30 IST** (≥2.5 h apart, ≤3 fresh Gemini generations per run —
  staggered, never a burst), and the `weekly-digest` on **Sunday ≥ 09:00 IST**
  (idempotent per ISO week). Jobs claim-then-run through the database, so
  parallel pings and parallel instances can never double-execute anything.
- **One ping drives everything** — point any free cron/uptime bot at
  **`/health`** (public: DB + AI + per-job schedule report, throttled tick via
  `after()`) or **`/api/cron/tick`** (authenticated with
  `Authorization: Bearer $CRON_SECRET`, or `?key=$CRON_SECRET` for headerless
  pingers, full per-job report). **No GitHub Actions minutes are spent on
  operations anymore** — `ops.yml` is now a manual fire-drill only.
- **GitHub Actions minutes reclaimed** — the scheduled 15-minute `ops.yml`
  workflow is gone; CI (`ci.yml`) and the PR preview assertion (`preview.yml`)
  stay. `vercel.json` keeps two UTC-scheduled backup crons (Hobby-safe):
  `00:30 UTC` = 06:00 IST pre-morning-peak prefetch and `03:30 UTC Sunday` =
  09:00 IST digest.
- **Vercel × Turso integration aliases** — connected the Turso integration in
  the Vercel dashboard and the app picks it up with zero config: it honours
  `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` (what the integration injects), the
  classic `DATABASE_URL` / `DATABASE_AUTH_TOKEN`, and the legacy
  `LIBSQL_URL` / `LIBSQL_AUTH_TOKEN` — in that priority order. No
  `DATABASE_URL` needed on Vercel anymore.
- **Scheduler unit tests** — the IST clock conversion, peak windows, city-slice
  rotation, cooldown gating and the Sunday calendar are pure functions covered
  by `tests/unit/scheduler.test.ts`; the E2E harness gained an ops-plane phase
  that boots the production build and asserts `/health` + tick auth + gating.

## What's new in v3.2 — Turso permanence, hard refresh, predictive alerts, digests

- **Hosted Turso database (libSQL)** — on Vercel, SQLite `/tmp` is ephemeral;
  set `DATABASE_URL` (`libsql://…`) + `DATABASE_AUTH_TOKEN` and family data plus
  all backend caches become **permanent** across redeploys and cold starts. The
  Prisma datasource stays `sqlite` — a driver adapter (`@prisma/adapter-libsql`)
  transparently talks to Turso, so no other code changes. Local `file:` URLs keep
  working unchanged; Turso's free tier covers this app comfortably.
- **Background AQI heartbeat every 10-15 minutes** (`/api/cron/refresh-aqi`) —
  a scheduled job refreshes recently served places + the whole city network +
  member locations into the backend database, so users are **always served from
  our own store** and upstream APIs see one polite fetch per place per period
  (GitHub Actions `ops.yml` runs it every 15 min; long-running hosts already had
  the in-process refresher).
- **Refresh + Hard Refresh buttons** (both in the header and the freshness strip) —
  *Refresh* re-asks the backend (instant, upstream untouched, background
  revalidation); *Hard Refresh* makes the backend re-pull the source, update its
  own database for that location, then serve the fresh snapshot (rate-guarded,
  1 fetch / place / 30 s, with a graceful stored-snapshot fallback).
- **Trend-based predictive alerts** — the stored hourly forecast is scanned for
  the first hour a member's personal limit would be crossed: "AQI 210 will cross
  your 200 limit in ~2 h", at most once per member per 12 h (separate ledger kind
  in `AlertLog`). Threshold alerts keep their 6-hour anti-spam window.
- **Per-member weekly digest (Sunday)** — `/api/cron/weekly-digest` (vercel.json
  Sunday 09:00 IST + ops.yml backup) sends every located member an exposure
  summary of their week: average AQI, worst and cleanest day, days in Poor-or-
  worse air, days above their own limit. Idempotent per ISO week.
- **Compare-page verdicts pre-warmed by cron** — the prefetch now bakes the
  cached AI ranking verdicts for the most polluted cities BEFORE peak hours, so
  the compare page opens with its analysis already generated.
- **AI answers cached 2.5-3 h with subtle jitter** — briefing + insight keys use
  a 3-hour time bucket and a deterministic per-key jitter (150-180 min), so
  expiries never align into a quota spike and a place costs one model call per
  AI refresh period. Chat first-turn answers live 1.5-2 h.
- **Upstash Redis global rate limiter (opt-in)** — set `UPSTASH_REDIS_REST_URL` +
  `UPSTASH_REDIS_REST_TOKEN` and the AI budgets are enforced across every
  serverless instance (2 Redis commands per request; the in-memory tier stays as
  the instant first line and covers deployments without Redis).
- **Alert fallback channel: Telegram** — when no subscribed browser device can
  be reached, alerts fall back to a Telegram bot chat (deployment-wide via env,
  per-account targets saved encrypted from the alerts menu). Free-tier friendly
  and no-op silently when not configured.
- **CI/CD hardened** — `ci.yml` fix (PR trigger), new `preview.yml` waits for the
  Vercel preview on every PR and **asserts `/api/ai-status`**, new `ops.yml`
  schedules the 15-minute AQI refresh, Sunday digest and pre-peak warm-ups.

## What's new in v3.3 — Turso writes verified end-to-end, Telegram-only alerts

- **Turso persistence actually works now** — on hosted libSQL the Hrana transport
  surfaces numeric columns as REAL floats, which made every Prisma BigInt write
  fail with P2023 ("number must be an integer"). All epoch columns now store ISO
  text timestamps; existing caches/ledgers are upgraded in place (they are pure
  caches — nothing user-owned is dropped). Verified against a live Turso database:
  cold fetch → persist → warm ~15 ms reads → hard refresh → 20/20 cron refresh →
  alert evaluation with the anti-spam ledger written and read back correctly.
- **Telegram-only fallback** — the WhatsApp Cloud API path is removed (coming back
  later); Telegram covers the browser-closed case with a 2-minute setup.
- **Refresh interval aligned to the 10-15 minute policy** — the in-process
  refresher now ticks every 12 min (was 5) alongside the 15-minute cron heartbeat.
- **AlertLog index fixed** (`@@index([memberId, sentAt])` typo) and the schema
  regenerated.

## What's new in v3.0 — backend-owned data, cron prefetch, push alerts, CI

- **Backend cache architecture** (`src/lib/kv-cache.ts` + `src/lib/data-store.ts`) —
  every public read (air quality, city comparison, geocoding) is served from a
  two-tier cache: process memory → SQLite (`DataCache` table). A **fresh** copy
  answers with zero upstream calls; a **stale** copy answers instantly while a
  background revalidation runs after the response (`next/server after()`); only a
  **cold** first-visit key awaits Open-Meteo. Traffic spikes can no longer exhaust
  any API budget — one fetch per place per period, regardless of how many users ask.
- **Persistent AI store** (`src/lib/ai-store.ts`) — briefings, insights and
  first-turn chat answers are written to the `AiCache` SQLite table when generated
  and served from it afterwards: fresh copies cost **zero model calls** (even after
  a cold start or a redeploy), provider failures serve the last good copy stale,
  and degraded (NLP) answers are only reused while the real provider is still down.
- **Cron prefetch before the peaks** (`/api/cron/prefetch` + `vercel.json`) — twice
  a day (06:00 and 17:30 IST, scheduled in UTC) the backend refreshes every
  monitored city + every family member's own location, pre-generates AI briefings
  for the worst-air cities and member locations (paced by the quota governor), and
  evaluates family alert thresholds. Users arrive to a warm cache.
- **Family push alerts** (`public/sw.js` + `src/lib/alerts.ts`) — each family member
  can set a personal AQI threshold (50–500) for their own location in the Health
  tab. When the backend sees the air cross that limit (evaluated against cached
  data only — alert checks never call upstream), it sends a **Web Push
  notification** (PWA) to every signed-in device of the account, with a 6-hour
  anti-spam window per member. VAPID keys are generated automatically and stored in
  the database — push works with zero configuration.
- **Background refresher for long-running hosts** (`src/lib/refresher.ts` +
  `src/instrumentation.ts`) — on Docker/Render/Railway/VPS a staggered loop
  re-fetches recently served locations every 5 minutes and stores the snapshots in
  the database. On serverless, stale-while-revalidate reads + the cron prefetch do
  the same job.
- **Empirical Flash model chain** — the candidate chain tries the current Flash
  generation `gemini-3.8-flash` first (the API itself steers new keys to it),
  then Google's maintained `gemini-flash-latest` alias, then the rest of the 3.x
  and 2.x Flash range; any name Google has not shipped simply 404s and the chain
  moves on. New releases are picked up with zero code change.
- **Language-aware NLP copilot** — the built-in fallback engine detects English /
  Hinglish / Devanagari and answers in the user's style, grounded in the live AQI
  block. Chat, briefings and insights all degrade to it on zero quota.
- **GitHub Actions CI** (`.github/workflows/ci.yml`) — every push runs the unit
  suite, the production build and the full end-to-end AI harness (mock Gemini API +
  standalone server): model negotiation, caching, streaming chat, rate limiting,
  fallback chains and fail-fast diagnostics.
- **Leaner repo** — the legacy bun mini-service and its spawn fallback were removed;
  the data path is a single in-process module. Docs, env examples and the schema
  were regenerated to match.

## What's new in v2.6 — quota governor, NLP copilot, lazy AI fetching

- **Outbound Gemini traffic governor** (`src/lib/ai-quota.ts`) — every Gemini call
  passes through one process-wide gate: calls are serialised with a minimum gap
  (2.5 s, tunable via `GEMINI_MIN_GAP_MS`), a `429` puts the endpoint into a
  cooldown parsed from Google's own `retryDelay` hint, and callers fail **fast**
  (zero network I/O) while cooling down. Free-tier quota is never burned in bursts.
- **Geo-block detection** — Google rejects some host regions outright
  ("User location is not supported for the API use"). The governor recognises this,
  stops probing for 15 min, and `/api/ai-status` surfaces an actionable hint
  (keep the serverless function region in a supported one, e.g. Vercel
  **Washington, D.C. (iad1)**).
- **Lazy, staggered client fetching** (`src/lib/ai-scheduler.ts`) — AI cards only
  fetch when scrolled into view (IntersectionObserver), run through a global
  serial queue (one request at a time, 450 ms stagger, deduped by key), and every
  answer is cached in `sessionStorage` for 20–30 min per data snapshot.

## What's new in v2.5 / v2.4 (recap)

- **Hands-off model selection** — with just `GEMINI_API_KEY` set, the app calls
  `ListModels` once per instance, ranks every chat-capable Flash generation
  (newest first) and sticks to the winner for the process lifetime. A retired model
  name costs one silent 404 probe, never a broken app.
- **Native Google Gemini support** — chat, briefings, insights and **voice
  transcription** (multimodal audio understanding) run on Gemini's native
  Generative Language API. OpenAI-compatible keys keep working as a fallback.
- **Cached AI suggestions everywhere** — `/api/ai-insights` powers the situation
  analysis (Insights tab), the personalised health advisor (Health tab) and the
  ranking verdict (Compare tab), each cached per location + AQI band.
- **Rate limits on every AI endpoint** — sliding-window limiter per account
  (guests by IP): chat 12/5 min, briefing 24/5 min, insights 30/5 min, voice 10/5
  min, with `Retry-After` headers.
- **Mobile overflow fixed** — the Android-Chrome font-boosting that blew up the
  Compare ranking on phones is disabled globally; ranking rows fit 320 px screens.

## What's new in v2.3 (recap)

- **Accounts & privacy** — sign-in (email + password, scrypt-hashed, signed
  HttpOnly session cookies). The family shield is **private per account**.
- **Encrypted at rest** — family names, conditions, habits, member location labels,
  saved places and emails are AES-256-GCM encrypted in the database.
- **Per-member locations + hyperlocal naming** — each member can have their own
  place; GPS picks are reverse-geocoded server-side ("Vaishali, Uttar Pradesh",
  not "near Delhi"). Delhi is monitored per district, plus the full NCR belt
  including **Ghaziabad**.

## Architecture

```
Next.js 16 (App Router, TS, Tailwind 4, shadcn/ui, framer-motion, recharts)
├── src/instrumentation.ts        boots the background refresher per server process
├── src/app/page.tsx              single-page shell: header, tabs, chat, alerts, share
├── src/lib/aqi.ts                CPCB NAQI engine (breakpoints, categories, 67 cities)
├── src/lib/analytics.ts          WHO / cigarettes / dispersion / planner / patterns / anomalies
├── src/lib/health.ts             family risk engine v2 (radar + exposure budgets + thresholds)
├── src/lib/data-store.ts         THE read path: air quality / compare / geocode via kv-cache
├── src/lib/kv-cache.ts           two-tier cache (memory → SQLite) with stale-while-revalidate
├── src/lib/air-data-core.ts      the ONLY module that talks to Open-Meteo
├── src/lib/ai-provider.ts        portable AI layer: native Gemini API + any OpenAI-compatible API
├── src/lib/gemini.ts             pure Gemini helpers (contents mapping, SSE, ranking, JSON salvage)
├── src/lib/ai-quota.ts           outbound Gemini traffic governor (serialise, cooldown, geo-block)
├── src/lib/ai-cache.ts           memory TTL cache + single-flight + stale-while-error
├── src/lib/ai-store.ts           persistent AI results in SQLite (briefings/insights/chat)
├── src/lib/briefing-engine.ts    shared briefing resolver (route + cron warm-up)
├── src/lib/nlp-chat.ts           AERO Lite — language-aware NLP fallback copilot
├── src/lib/ai-scheduler.ts       client-side lazy fetching (IntersectionObserver + serial queue)
├── src/lib/alerts.ts             member threshold engine + Web Push sender (zero-config VAPID)
├── src/lib/push-client.ts        browser push plumbing (SW registration, subscribe/unsubscribe)
├── src/lib/refresher.ts          staggered background refresh loop for long-running hosts
├── src/lib/rate-limit.ts         sliding-window rate limiter (per account / per IP)
├── src/lib/scheduler.ts          BUILT-IN ops scheduler: IST windows + calendar gating,
│                                 claim-then-run job state (driven by one external ping)
├── src/lib/db.ts                 Prisma bootstrap (users, family, caches, alerts)
│                                 honours DATABASE_URL / TURSO_* / LIBSQL_* aliases
├── src/app/api/air-quality       served from the backend cache, enriched with analytics
├── src/app/api/compare           served from the backend cache (1 upstream call per grid)
├── src/app/api/geocode           locality search, cached 24 h
├── src/app/api/chat              AERO chat — SSE streaming, grounded, Hinglish-aware,
│                                 first turns answered from the persistent cache
├── src/app/api/briefing          daily briefing — persistent cache → Gemini → NLP → template
├── src/app/api/ai-insights       situation / health / compare analyses — persistent cache
├── src/app/api/asr               voice-to-text (Gemini audio understanding or Whisper)
├── src/app/api/alerts            Web Push subscriptions (GET key / POST / DELETE) + /test
├── src/app/health                PUBLIC ops status: DB + AI + scheduler jobs; each
│                                 ping triggers one throttled scheduler tick
├── src/app/api/cron/tick         authenticated scheduler tick (Bearer $CRON_SECRET
│                                 or ?key=) — runs only the jobs currently due
├── src/app/api/cron/prefetch     cache warmer: cities + member locations + briefings + alerts
├── src/app/api/family            Prisma CRUD with per-member alertThreshold
├── public/sw.js                  service worker: push events → system notifications
└── vercel.json                   backup crons (06:00 IST daily + Sunday 09:00 IST, in UTC)
```

**The data path.** Routes call `data-store`, never Open-Meteo. `data-store` reads
the two-tier cache; upstream is touched only by background refreshes and cold
first-visit keys. AI routes follow the same pattern through `ai-store`.

## Run it

Requires Node 20.9+.

```bash
npm install                 # also runs `prisma generate`
npm run db:push             # create/update the SQLite tables (needs DATABASE_URL, see .env.example)
cp .env.example .env        # optional: AI keys / DATABASE_URL
npm run dev                 # http://localhost:3000

# production
npm run build
npm start                   # runs the standalone server (honours PORT / HOSTNAME)
```

Docker:

```bash
docker build -t aeroguard-ai .
docker run -p 3000:3000 aeroguard-ai
```

## Deploy anywhere

| Platform | How | Notes |
| --- | --- | --- |
| Docker / K8s / Fly.io / Coolify | `docker build -t aeroguard-ai . && docker run -p 3000:3000 aeroguard-ai` | mount a volume on `/app/db` to persist family data + caches; the background refresher keeps them warm automatically |
| Render | Blueprint in `render.yaml` (New → Blueprint → this repo) | set `GEMINI_API_KEY` in the dashboard for AI features |
| Railway / Heroku / VPS (Node 20.9+) | `npm install && npm run build && npm start` | `PORT` is picked up automatically |
| Vercel | Import repo (Next.js auto-detected) — see the step-by-step below | serverless: SQLite lives per warm instance (ephemeral); crons + SWR keep caches warm |

### Deploy on Vercel, step by step

1. Open <https://vercel.com> → **Add New… → Project** → import `K-dubey09/H2S-air-mitra-2026`.
   Vercel auto-detects Next.js — leave build settings untouched.
2. **Add environment variables before the first deploy** (Project → *Environment Variables*):
   - `GEMINI_API_KEY` = your Gemini key from [Google AI Studio](https://aistudio.google.com/apikey)
     (free tier works; aliases `GOOGLE_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` also work)
   - optional: `AUTH_SECRET` (32+ random chars), `CRON_SECRET` (long random string —
     Vercel sends it as a Bearer token to the cron endpoints), `AI_API_KEY` if you
     prefer an OpenAI-compatible provider
   - for a permanent database, the EASIEST path is the Turso **integration**:
     Vercel dashboard → *Storage* → *Turso* → connect it to this project. It
     injects `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` itself and the app starts
     using the hosted database with ZERO extra variables (classic
     `DATABASE_URL` / `DATABASE_AUTH_TOKEN` also work — all alias sets are
     honoured)
3. **Check the Functions Region** (Project → *Settings → Functions*) — keep it on a
   **United States** region (default: Washington, D.C. `iad1`). Google's Gemini API
   rejects requests from some host regions with *"User location is not supported for
   the API use"* — a US region is always safe. Verify any deployment at `/api/ai-status`.
4. Click **Deploy**. The cron jobs in `vercel.json` are picked up automatically
   (Hobby plan cron frequency is capped by Vercel; the warm-up is harmless whenever it runs).

**Note on serverless storage:** Vercel functions have a read-only filesystem, so
the SQLite file lives in `/tmp` per warm instance — family data resets on recycle.
**Recommended fix (v3.2+): keep Turso.** Either connect the Vercel × Turso
integration (Storage → Turso → Connect — zero variables to set, see above), or
create a free database manually at [turso.tech](https://turso.tech)
(`turso db create aeroguard --location ncr`) and set in Vercel:

```bash
DATABASE_URL="libsql://aeroguard-<org>.turso.io"
DATABASE_AUTH_TOKEN="<turso db tokens create aeroguard>"
# or simply rely on the integration's TURSO_DATABASE_URL / TURSO_AUTH_TOKEN
```

Family data + every backend cache (air snapshots, AI answers, push subscriptions)
become permanent — the schema, migrations and all SQL are identical (the libSQL
driver adapter handles the wire). No other setting changes.

### API keys without leaking them

The air-data APIs this app uses (Open-Meteo) are **free and keyless**. The only secret
you may need is one AI key (`GEMINI_API_KEY` — recommended — or any OpenAI-compatible
`AI_API_KEY`), and it is read **exclusively inside server API routes** — it is never
shipped to the browser. Rules that keep it that way:

1. **Never commit `.env` files.** `.gitignore` already excludes `.env*` (except
   `.env.example`, which contains no real values). For local development use:
   ```bash
   cp .env.example .env.local    # then paste your real key into .env.local
   ```
   Verify git cannot see it: `git check-ignore .env.local` must print the file name.
2. **Set secrets in the platform, not in the repo** — Vercel: *Project → Settings →
   Environment Variables → add `GEMINI_API_KEY` → Save → Redeploy*.
3. **Never prefix secrets with `NEXT_PUBLIC_`** — anything with that prefix is
   embedded into the browser bundle and visible to everyone.
4. **Check before every push** — `git status` must never list `.env` / `.env.local`.
5. **If a key ever does leak**, treat it as burned: revoke/rotate it in the provider
   dashboard within minutes, then update the platform env var.

### Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `AUTH_SECRET` | recommended | Random string (32+ chars) — keys session cookies + AES-256-GCM field encryption (family names, conditions, emails, channels). Generate: `openssl rand -base64 48` |
| `DATABASE_URL` | no | Local: SQLite `file:` URL (defaults to `<project>/db/custom.db`). Hosted: `libsql://…` Turso URL → permanent storage. On Vercel the Turso **integration** names work automatically — see the next two rows |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | no | What the **Vercel × Turso integration** injects (Storage → Turso → Connect). Accepted as-is — with these set, no `DATABASE_URL` is needed |
| `DATABASE_AUTH_TOKEN` / `LIBSQL_*` | no | Classic manual-setup names (`DATABASE_URL` + `DATABASE_AUTH_TOKEN`) and legacy libSQL aliases — all honoured, priority: `DATABASE_URL` → `TURSO_DATABASE_URL` → `LIBSQL_URL` |
| `GEMINI_API_KEY` | no | **recommended** — native Google Gemini key ([AI Studio](https://aistudio.google.com/apikey), free tier) → AI chat, briefing, insights, voice. Aliases `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` |
| `GEMINI_MODEL` | no | pin one Gemini model; otherwise the best Flash model is **auto-negotiated** from the key (ListModels, 30-min cache, sticky winner) |
| `GEMINI_BASE_URL` | no | advanced — custom Gemini-compatible endpoint base; useful as a relay when the host region is geo-blocked |
| `GEMINI_MIN_GAP_MS` | no | minimum gap between outbound Gemini calls (default `2500`) |
| `AI_PROVIDER` | no | force a provider: `gemini` \| `openai` (otherwise auto-detected: Gemini first) |
| `AI_API_KEY` | no | any OpenAI-compatible key (alias `OPENAI_API_KEY`) |
| `AI_BASE_URL` | no | provider base URL (default `https://api.openai.com/v1`) |
| `AI_MODEL` | no | chat model (default `gpt-4o-mini`) |
| `AI_ASR_MODEL` | no | speech-to-text model (default `whisper-1`) |
| `CRON_SECRET` | no | when set, `/api/cron/tick` + every `/api/cron/*` endpoint requires `Authorization: Bearer <secret>` (Vercel Cron sends exactly this; `?key=<secret>` also accepted for headerless pingers) |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | no | opt-in **global** rate limiter across all instances (Upstash REST, free tier works) — without it the limiter is per-instance in-memory |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | no | deployment-wide Telegram fallback for alerts when no browser device is reachable. **With the bot token set, the bot itself becomes a queryable assistant** (see "AERO on Telegram" below) |
| `TELEGRAM_WEBHOOK_SECRET` | no | rejects Telegram-webhook calls that do not come from Telegram (`openssl rand -hex 24`); the bot also works without it |
| `TELEGRAM_WEBHOOK_URL` | no | explicit webhook URL override — defaults to the production domain + `/api/telegram/webhook` |
| `ALERT_CONTACT` | no | contact URI included in Web Push VAPID headers (`mailto:` or `https:`) |
| `PORT` / `HOSTNAME` | no | standalone server binding (auto-set by most platforms) |

Diagnostics: open `/api/ai-status` on any deployment to see the active provider,
negotiated model, quota-cooldown / region-block state, governor counters and the
backend cache mode (memory-only vs persistent). No secrets are returned.

Without any AI key the app stays fully usable: AERO chat falls back to **AERO Lite**
(the language-aware NLP copilot), briefings and insight cards fall back to
deterministic AQI-based guidance. Air data itself needs **no keys at all**.

### AI troubleshooting (one command)

If AI features answer in "offline mode", hover the amber chip in the UI — it
surfaces the exact server-side reason. For a full diagnosis of the key itself:

```bash
GEMINI_API_KEY=your-key node scripts/verify-gemini.mjs
```

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Gemini rejected the API key` | Wrong/expired key, or key with HTTP-referrer restrictions | Create a server-allowed key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey), set `GEMINI_API_KEY`, **redeploy** |
| `…not reachable from this server's region` | Gemini API geo-restrictions on the host region | Deploy to a supported region — Vercel's default US region works, India works |
| `Generative Language API is not enabled` | API not enabled on the key's Google project | Re-create the key in Google AI Studio |
| `quota is exhausted on every candidate model` | Free-tier RPM limits hit | The app already skips to the next model and cools down; cached answers keep flowing meanwhile |
| Answers show `offline rules` chip | Provider error or no key | Check the chip's tooltip for the surfaced reason |

### Push alerts, refresh & cron (PWA)

1. **Enable on a device**: sign in → bell icon (top bar) → *Device push alerts* → on.
   The browser asks for notification permission and registers the device.
2. **Set member limits**: Health tab → edit a member → *Push alert threshold* →
   pick 50–500 AQI for their own location.
3. **Delivery**: the 15-minute AQI heartbeat, the cron prefetch and the in-process
   refresher all evaluate every member against the cached air data. A crossing
   sends a Web Push to all of the account's devices (6-hour anti-spam window per
   member); a **forecast crossing within 6 h** fires a predictive alert (12-hour
   window). If no device can be reached, the Telegram fallback fires.
4. **Backup channel**: bell icon → *Backup channel* → save a Telegram chat id
   (encrypted per account). Deployment-wide credentials come from the env vars
   above.
5. **Weekly digest**: every Sunday 09:00 IST each member receives their exposure
   summary (avg AQI, worst/cleanest day, days above their limit).
6. **Refresh buttons**: *Refresh* re-asks the backend store (upstream untouched);
   *Hard Refresh* makes the backend re-pull the source and update its own
   database before answering.
7. **Cron schedule** — everything is built in (`src/lib/scheduler.ts`), scheduled
   in IST: the AQI heartbeat every 12 min, AI warming inside the 05:30-10:30 &
   16:00-21:30 IST peak windows, the Sunday 09:00 IST digest. A single external
   ping (see the next section) drives it; `vercel.json` adds UTC backup crons
   (`30 0 * * *` = 06:00 IST prefetch, `30 3 * * 0` = Sunday 09:00 IST digest).

### AERO on Telegram — query the air from chat (set up once, 2 minutes)

The bot is a full assistant inside Telegram, not just an alert sender. With
`TELEGRAM_BOT_TOKEN` in the environment (it already self-registers its webhook
from the daily `/health` ping — no manual setup), anyone can open the bot chat
and:

**Ask in plain words** — English, Hindi or Hinglish:

- "aqi in Ghaziabad" · "how is Noida today" · "ghaziabad ka aqi kya hai"
- "kya mask pehnu?" · "should the kids play outside?" · "forecast for tomorrow"
- every answer is grounded in the live CPCB/NAQI data block (same pipeline as
  the in-app copilot: Gemini first, the AERO Lite NLP engine as fallback)

**Slash commands**:

| Command | What it does |
| --- | --- |
| `/aqi [place]` | live AQI + dominant pollutant + trend for any place |
| `/forecast [place]` | next 6-24 h outlook with the peak hour |
| `/location <place>` | set the chat's home location (what alerts watch) |
| `/alerts on` / `/alerts off` | threshold + predictive alerts to this chat |
| `/threshold <n>` | your AQI limit (default 200, CPCB scale 30-480) |
| `/digest` | your weekly air report right now |
| `/help` | the full menu |

**Proactive messages** (scheduler-driven, IST): threshold breach alerts, a
heads-up when the forecast predicts your limit will be crossed within ~2-3
hours ("AQI will cross your limit within ~2 hours"), and the Sunday ≥ 09:00 IST
weekly digest. Anti-spam: at most one alert per chat per 6 h, digest once per
week. Optional hardening: set `TELEGRAM_WEBHOOK_SECRET` so only Telegram can
drive the webhook. Ops status anytime: `GET /api/telegram/webhook` (no secrets)
or the `telegramBot` block in `/health`.

### Scheduled jobs without GitHub Actions minutes (set up once, 3 minutes)

Every background job is already inside the app, scheduled on IST wall-clock and
the calendar. The deployment only needs SOMEONE to ping it every few minutes —
any free monitoring service works. Pick ONE of the two URLs below:

| URL | Auth | What you get |
| --- | --- | --- |
| `https://<app>.vercel.app/health` | none (public) | status JSON + background tick (throttled to one per 55 s); `503` = DB down, so it doubles as uptime monitoring |
| `https://<app>.vercel.app/api/cron/tick` | `Authorization: Bearer $CRON_SECRET` or `?key=$CRON_SECRET` | same jobs, synchronous full per-job report |

**Recommended: cron-job.org** (free, supports custom headers, 1-minute
precision):

1. Sign up at <https://cron-job.org> (free) → Dashboard → **Create cronjob**.
2. **URL**: `https://<app>.vercel.app/api/cron/tick`.
3. **Schedule**: every 5 minutes ("Every 5 minutes" preset) — anything from 1
   to 15 minutes works; the app decides what is actually due.
4. **Advanced → Header** (under Request headers): name `Authorization`, value
   `Bearer <your CRON_SECRET value>`.
5. Save and enable. Open **History** after a few minutes — you should see
   `200 OK` responses with the tick report.

**Alternative: UptimeRobot** (free, no custom headers needed): Add New Monitor →
HTTP(s) → URL `https://<app>.vercel.app/health` → interval 5 minutes. The public
health route self-throttles, so a headerless pinger is safe. Its uptime alerts
also email you when the database is unreachable (health returns 503).

The built-in jobs then run on IST time no matter when the pings arrive:

| Job | IST schedule | What it does |
| --- | --- | --- |
| `aqi-refresh` | every 12 min | refreshes recent places + rotating city slice + member locations into the backend DB, then evaluates threshold + predictive alerts (Web Push → Telegram fallback) |
| `ai-briefings` | 05:30-10:30 & 16:00-21:30 IST, ≥2.5 h apart | bakes Gemini briefings for the worst cities before the pollution peaks (≤3 fresh generations per run, governor-paced) |
| `ai-verdicts` | same windows | pre-warms compare-page AI verdicts (≤2/run) |
| `weekly-digest` | Sunday ≥ 09:00 IST | per-member weekly exposure digest push (idempotent per ISO week) |

`vercel.json` keeps two UTC-scheduled Vercel Cron BACKUPS (signed with
`$CRON_SECRET` automatically; Hobby plan allows exactly these two):
`00:30 UTC` = 06:00 IST daily prefetch · `03:30 UTC Sunday` = 09:00 IST digest.

### CI & manual ops

One-time setup on GitHub (repo Settings → Secrets and variables → Actions):

- Optional (preview PR check): **Secret** `VERCEL_TOKEN`, **Variables**
  `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`
- Optional (manual fire-drill): **Variable** `APP_URL` + **Secret** `CRON_SECRET`

`ci.yml` runs the unit suite, the production build and the E2E harness on every
push and PR; `preview.yml` asserts `/api/ai-status` on every PR's Vercel
preview; `ops.yml` is a MANUAL fire-drill now (Actions tab → Run workflow →
choose tick / refresh-aqi / prefetch / weekly-digest) — scheduled minutes are
never consumed.

### Tests

```bash
npm test            # unit tests: auth crypto, sessions, CPCB engine, analytics,
                    # health, rate limiter (memory + Upstash global tier), AI cache
                    # (subtle TTLs, 3-hour buckets), two-tier kv-cache (SWR), alert
                    # threshold + predictive crossing engine, weekly digest,
                    # fallback channels, briefing engine, Gemini mapping & SSE
                    # parsing, model ranking, thinking config, provider selection,
                    # quota governor, NLP copilot, client scheduler, IST ops
                    # scheduler (clock conversion, peak windows, job gating)
npm run build       # production build (standalone output)
npm run e2e         # boots a mock Gemini API + the production build and
                    # verifies the whole AI pipeline end-to-end: model
                    # negotiation, caching, streaming chat, rate limiting,
                    # fallback chains, fail-fast diagnostics and the ops
                    # plane (/health status + tick auth + job gating)
```

CI (`.github/workflows/ci.yml`) runs `npm test`, `npm run build` and `npm run e2e`
on every push and pull request; `preview.yml` asserts `/api/ai-status` on every
PR's Vercel preview; `ops.yml` stays available as a manual fire-drill — no
scheduled minutes.

## Data & scale honesty

- **Headline AQI — station-first**: the nearest CPCB/SPCB ground monitor via the
  **official data.gov.in CPCB CAAQMS feed** (keyless; optional `DATA_GOV_IN_API_KEY`
  for higher limits), with WAQI (`WAQI_API_KEY`) as an optional secondary source;
  raw concentrations are re-indexed on the official CPCB breakpoints (WAQI's own
  US-EPA number is ignored). Where no
  monitor covers the point, a CAMS model estimate is used — the source chip on
  the dashboard always states which of the two fed the headline and why other
  platforms legitimately show different numbers (extrapolation past 500,
  US EPA scale, 24-h city averages).
- Hourly chart / daily aggregates / forecast: Open-Meteo Air Quality API (CAMS
  global model) — during severe NCR episodes the model reads 1.5–3× below the
  real monitors.
- Index: CPCB National AQI (sub-index per pollutant, overall = max), capped at
  the official 500 — raw concentrations past the top breakpoints are flagged
  "beyond index" rather than extrapolated.
- Health guidance is informational, not medical advice.

## Feature tour

1. **Dashboard** — glowing CPCB gauge, atmosphere telemetry, 7-pollutant grid with
   WHO markers, indoor-air simulator, family shield, 24-hour colour strip, activity
   verdicts, AI daily briefing, weekly rhythm.
2. **Forecast** — 72-h chart (past 24 h + next 48 h, NOW line, PM2.5 overlay),
   12-day daily bars, pollutant contribution donut, "a typical day" curve, anomaly feed.
3. **Compare** — 67 cities ranked live, Δ vs your location, your rank, filter.
4. **Health** — mask/ventilation/outdoor policy, family risk radar with per-member
   **push alert thresholds**, cigarette exposure per member, 36-hour activity planner.
5. **Insights** — full AI briefing (copy button), situation room, next-24 h decoded,
   weekly signature, CPCB cheat-sheet.
6. **Global** — location command bar (recents, 67 cities, any-place search, GPS),
   threshold + device push alerts, share card, voice chat, dark/light.
