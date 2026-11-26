# AeroGuard AI — Air Quality Command Center

**Hack2skill PromptWars · Main Challenge 06: Urban Air Quality Assistant · v2.6**

AeroGuard AI is a mission-control style air-quality copilot for India. It turns live
atmospheric model data (Open-Meteo CAMS) into CPCB-scale AQI, advanced analytics,
AI mission briefings, a family health shield, activity planning, alerts and a
voice-enabled assistant — for **any city, district or locality in India**, down to
exact GPS coordinates.

---

## What's new in v2.6 — quota governor, NLP copilot, lazy AI fetching

- **Outbound Gemini traffic governor** (`src/lib/ai-quota.ts`) — every Gemini call
  now passes through one process-wide gate: calls are serialised with a minimum gap
  (2.5 s, tunable via `GEMINI_MIN_GAP_MS`), a `429` puts the endpoint into a
  cooldown parsed from Google's own `retryDelay` hint, and callers fail **fast**
  (zero network I/O) while cooling down. Free-tier quota is no longer burned in
  bursts; fallbacks answer instantly instead.
- **Geo-block detection** — Google rejects some host regions outright
  ("User location is not supported for the API use"). The governor recognises this,
  stops probing for 15 min, and `/api/ai-status` surfaces an actionable hint
  (move the serverless function region to a supported one, e.g. Vercel
  **Washington, D.C. (iad1)**, or point `GEMINI_BASE_URL` at a compatible relay).
- **AERO Lite — built-in NLP copilot** (`src/lib/nlp-chat.ts`) — when the model
  layer is unavailable (no key, quota cooling, region block, network failure) the
  chat is still genuinely useful: a dependency-free intent engine (20+ intents,
  English/Hinglish/Devanagari detection, multi-turn follow-up inheritance) answers
  with live-data-grounded guidance on **zero AI quota**. Insight cards and
  briefings keep their deterministic templates.
- **Lazy, staggered client fetching** (`src/lib/ai-scheduler.ts`) — AI cards only
  fetch when scrolled into view (IntersectionObserver), run through a global
  serial queue (one request at a time, 450 ms stagger, deduped by key), and every
  answer is cached in `sessionStorage` for 20–30 min per data snapshot. Tab
  switches and reloads hydrate instantly from cache and cost the network nothing.
- Quality gates: unit tests extended to the governor, the NLP engine and the
  client scheduler (`npm test`), production build green, end-to-end run against a
  mock Gemini endpoint plus a live-key resilience check.

## What's new in v2.5 — zero-config Gemini Flash, leaner core

- **Hands-off model selection** — with just `GEMINI_API_KEY` set, the app calls
  `ListModels` once per instance, ranks every chat-capable Flash generation
  (newest first; lite / thinking / tts / image variants deprioritised) and sticks
  to the winner for the process lifetime. A retired model name costs one silent
  404 probe, never a broken app — new Gemini releases need **no code change and
  no `GEMINI_MODEL` pin**.
- **Generation-aware thinking control** — Gemini 2.5 models get `thinkingBudget: 0`
  (fastest answers), Gemini 3+ models correctly use `thinkingLevel` instead
  (mixing the two fields is a hard API error), and any thinking rejection retries
  once clean.
- **Leaner AI core** — the legacy sandbox SDK dependency is gone entirely; the AI
  layer is now pure Gemini REST + OpenAI-compatible REST, so provider selection is
  deterministic on every host and the dependency tree is smaller.
- **Repo hygiene** — dev databases, workspace tarballs and scaffold leftovers are
  no longer tracked in git (`.gitignore` hardened for `/db/*.db`, `/upload/`,
  `/download/`, archives).
- Quality gates: **61 unit tests** (`npm test`), production build green,
  end-to-end provider verified against a mock Gemini endpoint (discovery →
  streaming → cache → 429) plus a live-key resilience check.

## What's new in v2.4 — Gemini, cached AI, rate limits

- **Native Google Gemini support** — put a `GEMINI_API_KEY` (free from
  [Google AI Studio](https://aistudio.google.com/apikey)) in your platform env vars and
  AERO runs on Gemini's native Generative Language API — chat, briefings, insights and
  even **voice transcription** (multimodal audio understanding, no Whisper needed).
  Model auto-falls-back (gemini-2.5-flash → 2.0-flash) so a retired model name never
  breaks the app. OpenAI-compatible keys keep working exactly as before.
- **Real AI streaming in chat** — `/api/chat` now speaks SSE: AERO's answer appears
  token-by-token from Gemini (or any streaming OpenAI-compatible provider), with a stop
  button, live model chip ("Gemini · gemini-2.5-flash") and a typing indicator.
- **Cached AI suggestions everywhere** — new `/api/ai-insights` powers an
  **AI situation analysis** (Insights tab), a personalised **AI health advisor** (Health
  tab, names your family members) and an **AI ranking verdict** (Compare tab). Every
  answer is cached **30 min** per location + AQI band (stale-while-error up to 12 h), the
  client memoises across tab switches, and identical first chat turns are cached 15 min —
  so a whole neighbourhood browsing doesn't burn the API quota.
- **Rate limits on every AI endpoint** — sliding-window limiter per account (guests by
  IP): chat 12/5 min, briefing 24/5 min, insights 30/5 min, voice 10/5 min. Clean 429s
  with `Retry-After` headers and friendly messages.
- **Mobile overflow fixed** — the Android-Chrome font-boosting that blew up the Compare
  ranking on phones is disabled globally (`text-size-adjust: 100%`), the page can no
  longer scroll sideways, and the ranking rows were rebuilt with flexible truncating
  columns that fit 320 px screens.

## What's new in v2.3

- **Accounts & privacy** — sign-in (email + password, scrypt-hashed, signed HttpOnly
  session cookies). The family shield is **private per account**: without signing in
  nobody can view, add or receive family-specific advice — the Health tab shows a
  sign-in gate and AERO nudges guests to sign in when they ask for family advice.
- **Encrypted at rest** — family names, health conditions, outdoor habits, member
  location labels, saved place labels and account emails are AES-256-GCM encrypted
  in the database; login lookups use a deterministic HMAC instead of storing the
  raw email.
- **Per-member locations** — each family member can have their own place (search or
  GPS). Health cards show the **live AQI at each member's location** and advice is
  recomputed against that air, so a member living in a cleaner city gets different
  guidance than one in the smog.
- **Saved places** — signed-in users get their locations persisted server-side
  (deduped, newest 12) and surfaced as "Saved places" in the location picker on
  every device; GPS picks are reverse-geocoded and saved too.
- **Hyperlocal naming** — GPS points are reverse-geocoded via OSM Nominatim
  (server-side, cached 24 h) so you see "Vaishali, Uttar Pradesh" instead of
  "near Delhi". Delhi is now monitored per district (North/South/East/West,
  Rohini, Dwarka, Narela, Shahdara) plus more NCR satellites (Ghaziabad, Noida,
  Greater Noida, Gurugram, Faridabad, Bahadurgarh, Sonipat, Rohtak, Panipat,
  Karnal, Hapur, Bulandshahr, Loni, Bhiwadi, Alwar).
- **Quality** — 33 unit tests (`npm test`), real-browser overflow verification of
  every tab at desktop + mobile widths, and a hardened SQLite bootstrap that
  survives broken inherited `DATABASE_URL`s.

## What's new vs v1 (AirMitra)

| Area | v1 | v2 (AeroGuard AI) |
| --- | --- | --- |
| Coverage | 18 fixed cities | **67 monitored cities + unlimited pinpoint locations** (Open-Meteo geocoding: any district, town or locality) + GPS "use my location" |
| Pollutants | 6 | **7** — adds NH₃ (ammonia) |
| Analysis | AQI + trend | **WHO 2021 exceedance engine, cigarette-equivalent exposure, atmospheric dispersion scoring, anomaly detection (max/min/spike), 7-day "typical day" pattern, pollutant contribution donut, 12-day history+forecast daily bars** |
| AI | Chat only | **Streaming-style AI chat + AI Daily Briefing (SITUATION / OUTLOOK / ORDERS) + voice questions (speech-to-text)** — all grounded in live data and the family profile |
| Health | Basic family tips | **Risk radar score (0-100), per-member cigarette exposure, outdoor-hours aware advice, family banner in the nav** |
| Planning | Best window | **36-hour activity planner for 6 activities + 24-hour colour strip + clean-room indoor-air simulator** |
| Platform | Dashboard | **5 views: Dashboard / Forecast / Compare / Health / Insights**, 67-city live ranking with Δ vs your location, AQI threshold alerts (browser notifications), shareable 1200×630 AQI card (PNG / Web Share), PWA manifest, mission-control dark + light themes |

## Architecture

```
Next.js 16 (App Router, TS, Tailwind 4, shadcn/ui, framer-motion, recharts)
├── src/app/page.tsx              single-page shell: header, tabs, chat, alerts, share
├── src/lib/aqi.ts                CPCB NAQI engine (breakpoints, categories, 67 cities)
├── src/lib/analytics.ts          WHO / cigarettes / dispersion / planner / patterns / anomalies
├── src/lib/health.ts             family risk engine v2 (radar + exposure budgets)
├── src/lib/air-data-core.ts      direct Open-Meteo integration + cache (deploy-anywhere data path)
├── src/lib/ai-provider.ts        portable AI layer: native Gemini API + any OpenAI-compatible API
├── src/lib/gemini.ts             pure Gemini helpers (message mapping, SSE parsing, model ranking, JSON salvage)
├── src/lib/ai-cache.ts           TTL cache + single-flight + stale-while-error for every AI result
├── src/lib/rate-limit.ts         sliding-window rate limiter (per account / per IP)
├── src/app/api/air-quality       fetches + enriches with analytics
├── src/app/api/compare           67-city batch snapshot (1 upstream call)
├── src/app/api/geocode           locality search (India-first ranking)
├── src/app/api/chat              AERO chat — real SSE token streaming, grounded, Hinglish-aware, cached first turns
├── src/app/api/briefing          cached AI daily briefing (1 h TTL per location)
├── src/app/api/ai-insights       cached AI suggestions: situation / health / compare modes
├── src/app/api/asr               voice-to-text (Gemini audio understanding or Whisper)
├── src/app/api/family            Prisma CRUD (SQLite)
└── mini-services/air-service     OPTIONAL bun service (:3031) — sandbox fallback only
    ├── /air-quality?city=|lat=,lon=    7 pollutants, weather, 288 h series, 12-day daily
    ├── /compare?ids=...                multi-location batch (comma-separated coords)
    └── /geocode?q=...                  geocoding proxy with smart retry
```

**How the data path resolves.** API routes first try Open-Meteo directly
in-process (works on any host with normal egress: Docker, Render, Railway,
Fly, VPS, serverless). Set `AIR_SERVICE_URL` to proxy to an externally hosted
air-service instead. On hosts without process egress (strict corporate
proxies, offline dev boxes) the routes automatically boot the local bun
mini-service as a fallback — so the original dev workflow still works.

## Run it

Requires Node 20.9+ (bun optional).

```bash
npm install                 # also runs `prisma generate`
npm run db:push             # create/update the SQLite family table (needs DATABASE_URL, see .env.example)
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

The repo is deployment-agnostic. What changed to make that true:

- **Data path**: Open-Meteo is now called in-process (`src/lib/air-data-core.ts`); the
  bun mini-service is only a fallback for egress-restricted hosts, so no subprocesses
  are needed on normal hosts.
- **AI path**: native Google Gemini when `GEMINI_API_KEY` is set (best Flash model
  negotiated automatically); else any OpenAI-compatible endpoint via `AI_API_KEY`.
  All AI results are cached and rate-limited (see v2.4 above).
- **Runtime**: `npm start` runs the Next.js standalone server with plain Node and
  honours `PORT` / `HOSTNAME` (Render, Railway, Fly, Heroku, K8s all set `PORT`).
- **Database**: `db.ts` resolves SQLite automatically (`db/custom.db`); no `.env`
  required to boot.

| Platform | How | Notes |
| --- | --- | --- |
| Docker / K8s / Fly.io / Coolify | `docker build -t aeroguard-ai . && docker run -p 3000:3000 aeroguard-ai` | mount a volume on `/app/db` to persist family data |
| Render | Blueprint in `render.yaml` (New → Blueprint → this repo) | set `GEMINI_API_KEY` in the dashboard for AI features |
| Railway / Heroku / VPS (Node 20.9+) | `npm install && npm run build && npm start` | `PORT` is picked up automatically |
| Vercel | Import repo (Next.js auto-detected) — see **“Deploy on Vercel, step by step”** below | serverless: use a hosted DB instead of SQLite for the family feature (or accept ephemeral data); set `GEMINI_API_KEY` for AI/voice |

### Deploy on Vercel, step by step

1. **Push this repo to GitHub** (already done) and open <https://vercel.com> → **Add New… → Project**.
2. **Import** the `K-dubey09/H2S-air-mitra-2026` repository. Vercel auto-detects Next.js —
   leave **Build Command** (`npm run build`) and **Output** settings untouched.
3. **Add environment variables before the first deploy** (Project → *Environment Variables*):
   - `GEMINI_API_KEY` = your Gemini key from [Google AI Studio](https://aistudio.google.com/apikey) (recommended — AI chat, briefings, insights and voice all run on it; free tier works)
   - optional: `AUTH_SECRET` (32+ random chars — keeps sign-in sessions and encryption stable across deploys), `AI_API_KEY` if you prefer an OpenAI-compatible provider instead
   - ⚠️ do **not** add `DATABASE_URL` unless you switch to a hosted DB (Turso/Neon/Supabase)
4. **Check the Functions Region** (Project → *Settings → Functions*) — keep it on a
   **United States** region (default: Washington, D.C. `iad1`). Google's Gemini API
   rejects requests from some host regions with *"User location is not supported for
   the API use"* — a US region is always safe. You can verify any deployment at
   `/api/ai-status`: it reports the active provider, model, and a clear hint when a
   region block or quota cooldown is in effect. (If you must keep functions closer
   to users, point `GEMINI_BASE_URL` at a Gemini-compatible relay hosted in a
   supported region instead.)
5. Click **Deploy**. First render may take a few extra seconds (serverless cold start);
   after that, AQI loads are typically 1–3 s and cached for 10 minutes per location.
6. **Changing a variable later?** Save it, then *Deployments → ⋯ → Redeploy* — env vars only
   take effect on a new deployment.

**Note on the family-health feature:** Vercel serverless functions have a read-only
filesystem, so family members added on Health tab are stored per warm instance
(`/tmp`) and reset when the instance recycles. For permanent storage set
`DATABASE_URL` to a hosted Postgres-compatible DB and swap the Prisma datasource
provider — the rest of the app needs no database at all.

### API keys without leaking them

The air-data APIs this app uses (Open-Meteo) are **free and keyless**. The only secret
you may need is one AI key (`GEMINI_API_KEY` — recommended — or any OpenAI-compatible
`AI_API_KEY`), and it is read **exclusively inside server API routes**
(`/api/chat`, `/api/briefing`, `/api/ai-insights`, `/api/asr`) — it is never shipped to
the browser. Rules that keep it that way:

1. **Never commit `.env` files.** `.gitignore` already excludes `.env*` (except
   `.env.example`, which contains no real values). For local development use:
   ```bash
   cp .env.example .env.local    # then paste your real key into .env.local
   ```
   Verify git cannot see it: `git check-ignore .env.local` must print the file name.
2. **Set secrets in the platform, not in the repo** — Vercel: *Project → Settings →
   Environment Variables → add `GEMINI_API_KEY` → Save → Redeploy*. Render/Railway have
   the same dashboard concept. This is the only place a production key should live.
3. **Never prefix secrets with `NEXT_PUBLIC_`** — anything with that prefix is embedded
   into the browser bundle and visible to everyone. This app needs no `NEXT_PUBLIC_`
   variables.
4. **Check before every push** — `git status` must never list `.env` / `.env.local`, and
   `git log --all --name-only -- '.env*'` should show only `.env.example`.
5. **If a key ever does leak**, treat it as burned: revoke/rotate it in the provider
   dashboard (OpenAI/Groq/OpenRouter → API Keys) within minutes, then update the
   platform env var. Deleting the file from a later commit is NOT enough — the key
   stays in git history until rotated.

### Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `AUTH_SECRET` | recommended | Random string (32+ chars) — keys session cookies + field encryption. Set it in Vercel/Render dashboards; rotating it invalidates sessions and encrypted data (by design). Falls back to `NEXTAUTH_SECRET`, then a dev default with a console warning |
| `DATABASE_URL` | no | SQLite `file:` URL; defaults to `<project>/db/custom.db`. On serverless the app auto-uses `/tmp` (writable). Broken paths are detected and ignored with a warning |
| `GEMINI_API_KEY` | no | **recommended** — native Google Gemini key ([AI Studio](https://aistudio.google.com/apikey), free tier) → AI chat, briefing, insights, voice. Aliases `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` |
| `GEMINI_MODEL` | no | pin one Gemini model; otherwise the best Flash model is **auto-negotiated** from the key (ListModels, 30-min cache, sticky winner) |
| `GEMINI_BASE_URL` | no | advanced — custom Gemini-compatible endpoint base (default Google's Generative Language API); useful as a relay when the host region is geo-blocked |
| `GEMINI_MIN_GAP_MS` | no | minimum gap between outbound Gemini calls (default `2500`); raise it if your tier is stricter |
| `AI_PROVIDER` | no | force a provider: `gemini` \| `openai` (otherwise auto-detected: Gemini first, then OpenAI-compatible) |
| `AI_API_KEY` | no | any OpenAI-compatible key → enables AI chat, briefing, voice (alias `OPENAI_API_KEY`) |
| `AI_BASE_URL` | no | provider base URL (default `https://api.openai.com/v1`; alias `OPENAI_BASE_URL`) |
| `AI_MODEL` | no | chat model (default `gpt-4o-mini`; alias `OPENAI_MODEL`) |
| `AI_ASR_MODEL` | no | speech-to-text model (default `whisper-1`) |
| — | — | Diagnostics: open `/api/ai-status` on any deployment to see the active provider, negotiated model, quota-cooldown / region-block state and cache size (no secrets returned) |
| `AIR_SERVICE_URL` | no | proxy air data to an externally hosted mini-service |
| `PORT` / `HOSTNAME` | no | standalone server binding (auto-set by most platforms) |

Without any AI key the app stays fully usable: AERO chat falls back to **AERO Lite**,
the built-in NLP copilot (intent detection + live AQI grounding, English and
Hinglish), briefings and insight cards fall back to deterministic AQI-based
guidance, and voice input returns a clear "not configured" message. Air data
itself needs **no keys at all** — Open-Meteo is free and keyless. Sign-in works
out of the box (SQLite + signed cookies); set `AUTH_SECRET` for production so
sessions survive restarts and encryption keys are yours alone.

### AI troubleshooting (one command)

If AI features answer in "offline mode", hover the amber chip in the UI — the
card now surfaces the exact server-side reason. For a full diagnosis of the
key itself, run the self-test (reads `GEMINI_API_KEY` from the environment or
an argument, never logs the key):

```bash
GEMINI_API_KEY=your-key node scripts/verify-gemini.mjs
```

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Gemini rejected the API key` | Wrong/expired key, or key with HTTP-referrer restrictions | Create a server-allowed key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey), set `GEMINI_API_KEY`, **redeploy** |
| `…not reachable from this server's region` | Gemini API geo-restrictions (e.g. Hong Kong/China egress) | Deploy to a supported region — Vercel's default US region works, India works |
| `Generative Language API is not enabled` | API not enabled on the key's Google project | Re-create the key in Google AI Studio |
| `quota is exhausted on every candidate model` | Free-tier RPM/limits hit | The app already skips to the next model; wait a minute or enable billing |
| Answers show `offline rules` chip | Provider error or no key | Check the chip's tooltip for the surfaced reason |

Behaviour notes: fatal errors (bad key, geo-block, disabled API) are sticky for
10 minutes and fail fast — one request, one call, clear reason. Rate-limit
429s on a single model are NOT fatal: the app silently falls through to the
next candidate model (free-tier limits are per model).

### Tests

```bash
npm test            # unit tests: auth crypto, sessions, CPCB engine, analytics,
                    # health, rate limiter, AI cache, Gemini mapping & SSE parsing,
                    # model ranking, thinking config, provider selection, quota
                    # governor, NLP fallback copilot, client AI scheduler, and the
                    # fallback engine (429/404/empty skip, fail-fast fatal errors)
npm run build       # production build (standalone output)
node scripts/e2e-ai-check.mjs   # boots a mock Gemini API + the production build
                    # and verifies the whole AI pipeline end-to-end: model
                    # negotiation, cache, streaming chat, rate limiting,
                    # fallback chain and fail-fast diagnostics
```

The suite covers password hashing, session tamper/expiry rejection, AES-GCM field
encryption roundtrips, CPCB breakpoint math, city coverage (Ghaziabad stays
Ghaziabad), WHO exceedance, the family risk engine, the AI rate limiter
(limit → block → window slide, per-account vs per-IP keying), the AI cache
(TTL hits, single-flight dedupe, stale-while-error, bounded eviction) and the
Gemini layer (system-instruction mapping, role merging, SSE frame parsing,
JSON salvage, Flash-model ranking, thinking-config selection, provider
detection from environment variables).

## Data & scale honesty

- Source: Open-Meteo Air Quality API (CAMS global model, ~11 km grid) — readings are
  model-grid estimates, ideal for hyperlocal awareness; for regulatory decisions refer
  CPCB/SPCB reference monitors.
- Index: CPCB National AQI (sub-index per pollutant, overall = max), categories Good → Severe.
- Health guidance is informational, not medical advice.

## Feature tour

1. **Dashboard** — glowing CPCB gauge (count-up + radar sweep), atmosphere telemetry
   (temp/RH/wind/dispersal/cigarette-equivalent), 7-pollutant grid with WHO markers,
   WHO guideline check, indoor-air simulator (windows/purifier/exhaust), family shield,
   24-hour colour strip, activity verdicts, AI daily briefing, weekly rhythm.
2. **Forecast** — 72-h chart (past 24 h + next 48 h, NOW line, PM2.5 overlay),
   12-day daily bars (history dimmed, forecast bright), pollutant contribution donut,
   "a typical day" hourly curve, anomaly feed.
3. **Compare** — 67 cities ranked live, Δ vs your location, most polluted / cleanest,
   your rank, filter.
4. **Health** — mask/ventilation/outdoor policy, family risk radar with editable
   members (age group, conditions, outdoor-hours slider), cigarette exposure per member,
   36-hour activity planner.
5. **Insights** — full AI briefing (copy button), situation room, next-24 h decoded,
   weekly signature, CPCB cheat-sheet.
6. **Global** — location command bar (recents, 67 cities, any-place search, GPS),
   threshold alerts with browser notifications, share card, voice chat, dark/light.
