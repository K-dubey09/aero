# AeroGuard AI — Air Quality Command Center

**Hack2skill PromptWars · Main Challenge 06: Urban Air Quality Assistant · v3.0**

AeroGuard AI is a mission-control style air-quality copilot for India. It turns live
atmospheric model data (Open-Meteo CAMS) into CPCB-scale AQI, advanced analytics,
AI mission briefings, a family health shield with per-member PWA push alerts,
activity planning and a voice-enabled assistant — for **any city, district or
locality in India**, down to exact GPS coordinates.

Everything is served **from the backend's own database**: users never wait on
upstream APIs, upstream keys are never exhausted by traffic, and AI output is
generated once and reused until the underlying data changes.

---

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
- **Empirical Flash model chain** — the candidate chain tries Google's maintained
  `gemini-flash-latest` alias first, then the 3.x Flash range, then the known 2.x
  pins; any name Google has not shipped simply 404s and the chain moves on. New
  releases are picked up with zero code change.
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
├── src/lib/db.ts                 Prisma + SQLite bootstrap (users, family, caches, alerts)
├── src/app/api/air-quality       served from the backend cache, enriched with analytics
├── src/app/api/compare           served from the backend cache (1 upstream call per grid)
├── src/app/api/geocode           locality search, cached 24 h
├── src/app/api/chat              AERO chat — SSE streaming, grounded, Hinglish-aware,
│                                 first turns answered from the persistent cache
├── src/app/api/briefing          daily briefing — persistent cache → Gemini → NLP → template
├── src/app/api/ai-insights       situation / health / compare analyses — persistent cache
├── src/app/api/asr               voice-to-text (Gemini audio understanding or Whisper)
├── src/app/api/alerts            Web Push subscriptions (GET key / POST / DELETE) + /test
├── src/app/api/cron/prefetch     cache warmer: cities + member locations + briefings + alerts
├── src/app/api/family            Prisma CRUD with per-member alertThreshold
├── public/sw.js                  service worker: push events → system notifications
└── vercel.json                   cron schedule (06:00 & 17:30 IST, expressed in UTC)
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
   - ⚠️ do **not** add `DATABASE_URL` unless you switch to a hosted DB
3. **Check the Functions Region** (Project → *Settings → Functions*) — keep it on a
   **United States** region (default: Washington, D.C. `iad1`). Google's Gemini API
   rejects requests from some host regions with *"User location is not supported for
   the API use"* — a US region is always safe. Verify any deployment at `/api/ai-status`.
4. Click **Deploy**. The cron jobs in `vercel.json` are picked up automatically
   (Hobby plan cron frequency is capped by Vercel; the warm-up is harmless whenever it runs).

**Note on serverless storage:** Vercel functions have a read-only filesystem, so the
SQLite file lives in `/tmp` per warm instance — family data resets on recycle. For
permanent storage set `DATABASE_URL` to a hosted Postgres-compatible DB and swap the
Prisma datasource provider; everything else needs no changes.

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
| `AUTH_SECRET` | recommended | Random string (32+ chars) — keys session cookies + field encryption. Falls back to `NEXTAUTH_SECRET`, then a dev default with a console warning |
| `DATABASE_URL` | no | SQLite `file:` URL; defaults to `<project>/db/custom.db`. On serverless the app auto-uses `/tmp`. Broken paths are detected and ignored with a warning |
| `GEMINI_API_KEY` | no | **recommended** — native Google Gemini key ([AI Studio](https://aistudio.google.com/apikey), free tier) → AI chat, briefing, insights, voice. Aliases `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` |
| `GEMINI_MODEL` | no | pin one Gemini model; otherwise the best Flash model is **auto-negotiated** from the key (ListModels, 30-min cache, sticky winner) |
| `GEMINI_BASE_URL` | no | advanced — custom Gemini-compatible endpoint base; useful as a relay when the host region is geo-blocked |
| `GEMINI_MIN_GAP_MS` | no | minimum gap between outbound Gemini calls (default `2500`) |
| `AI_PROVIDER` | no | force a provider: `gemini` \| `openai` (otherwise auto-detected: Gemini first) |
| `AI_API_KEY` | no | any OpenAI-compatible key (alias `OPENAI_API_KEY`) |
| `AI_BASE_URL` | no | provider base URL (default `https://api.openai.com/v1`) |
| `AI_MODEL` | no | chat model (default `gpt-4o-mini`) |
| `AI_ASR_MODEL` | no | speech-to-text model (default `whisper-1`) |
| `CRON_SECRET` | no | when set, `/api/cron/prefetch` requires `Authorization: Bearer <secret>` (Vercel Cron sends exactly this) |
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

### Push alerts & cron (PWA)

1. **Enable on a device**: sign in → bell icon (top bar) → *Device push alerts* → on.
   The browser asks for notification permission and registers the device.
2. **Set member limits**: Health tab → edit a member → *Push alert threshold* →
   pick 50–500 AQI for their own location.
3. **Delivery**: the cron prefetch and the background refresher evaluate every
   member against the cached air data; a crossing sends a Web Push to all of the
   account's devices (6-hour anti-spam window per member). Dead subscriptions are
   pruned automatically.
4. **Test**: bell icon → *Send test notification*.
5. **Cron schedule** (`vercel.json`, UTC): `30 0 * * *` = 06:00 IST and
   `0 12 * * *` = 17:30 IST — before the morning and evening pollution peaks.

### Tests

```bash
npm test            # unit tests: auth crypto, sessions, CPCB engine, analytics,
                    # health, rate limiter, AI cache, two-tier kv-cache (SWR),
                    # alert threshold engine, briefing engine, Gemini mapping &
                    # SSE parsing, model ranking, thinking config, provider
                    # selection, quota governor, NLP copilot, client scheduler
npm run build       # production build (standalone output)
npm run e2e         # boots a mock Gemini API + the production build and
                    # verifies the whole AI pipeline end-to-end: model
                    # negotiation, caching, streaming chat, rate limiting,
                    # fallback chains and fail-fast diagnostics
```

CI (`.github/workflows/ci.yml`) runs `npm test`, `npm run build` and `npm run e2e`
on every push and pull request.

## Data & scale honesty

- Source: Open-Meteo Air Quality API (CAMS global model, ~11 km grid) — readings are
  model-grid estimates, ideal for hyperlocal awareness; for regulatory decisions refer
  CPCB/SPCB reference monitors.
- Index: CPCB National AQI (sub-index per pollutant, overall = max), categories Good → Severe.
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
