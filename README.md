# AeroGuard AI — Air Quality Command Center

**PromptWars submission · Urban Air Quality Assistant · v2.0**

AeroGuard AI is a mission-control style air-quality copilot for India. It turns live
atmospheric model data (Open-Meteo CAMS) into CPCB-scale AQI, advanced analytics,
AI mission briefings, a family health shield, activity planning, alerts and a
voice-enabled assistant — for **any city, district or locality in India**, down to
exact GPS coordinates.

---

## What's new vs v1 (AirMitra)

| Area | v1 | v2 (AeroGuard AI) |
| --- | --- | --- |
| Coverage | 18 fixed cities | **48 monitored cities + unlimited pinpoint locations** (Open-Meteo geocoding: any district, town or locality) + GPS "use my location" |
| Pollutants | 6 | **7** — adds NH₃ (ammonia) |
| Analysis | AQI + trend | **WHO 2021 exceedance engine, cigarette-equivalent exposure, atmospheric dispersion scoring, anomaly detection (max/min/spike), 7-day "typical day" pattern, pollutant contribution donut, 12-day history+forecast daily bars** |
| AI | Chat only | **Streaming-style AI chat + AI Daily Briefing (SITUATION / OUTLOOK / ORDERS) + voice questions (speech-to-text)** — all grounded in live data and the family profile |
| Health | Basic family tips | **Risk radar score (0-100), per-member cigarette exposure, outdoor-hours aware advice, family banner in the nav** |
| Planning | Best window | **36-hour activity planner for 6 activities + 24-hour colour strip + clean-room indoor-air simulator** |
| Platform | Dashboard | **5 views: Dashboard / Forecast / Compare / Health / Insights**, 48-city live ranking with Δ vs your location, AQI threshold alerts (browser notifications), shareable 1200×630 AQI card (PNG / Web Share), PWA manifest, mission-control dark + light themes |

## Architecture

```
Next.js 16 (App Router, TS, Tailwind 4, shadcn/ui, framer-motion, recharts)
├── src/app/page.tsx              single-page shell: header, tabs, chat, alerts, share
├── src/lib/aqi.ts                CPCB NAQI engine (breakpoints, categories, 48 cities)
├── src/lib/analytics.ts          WHO / cigarettes / dispersion / planner / patterns / anomalies
├── src/lib/health.ts             family risk engine v2 (radar + exposure budgets)
├── src/lib/air-data-core.ts      direct Open-Meteo integration + cache (deploy-anywhere data path)
├── src/lib/ai-provider.ts        portable AI layer: z-ai sandbox SDK, else any OpenAI-compatible API
├── src/app/api/air-quality       fetches + enriches with analytics
├── src/app/api/compare           48-city batch snapshot (1 upstream call)
├── src/app/api/geocode           locality search (India-first ranking)
├── src/app/api/chat              AERO chat (AI, grounded, Hinglish-aware)
├── src/app/api/briefing          cached AI daily briefing (1 h TTL per location)
├── src/app/api/asr               voice-to-text (AI)
├── src/app/api/family            Prisma CRUD (SQLite)
└── mini-services/air-service     OPTIONAL bun service (:3031) — sandbox fallback only
    ├── /air-quality?city=|lat=,lon=    7 pollutants, weather, 288 h series, 12-day daily
    ├── /compare?ids=...                multi-location batch (comma-separated coords)
    └── /geocode?q=...                  geocoding proxy with smart retry
```

**How the data path resolves.** API routes first try Open-Meteo directly
in-process (works on any host with normal egress: Docker, Render, Railway,
Fly, VPS, serverless). Set `AIR_SERVICE_URL` to proxy to an externally hosted
air-service instead. On sandboxed hosts where Node has no egress (e.g. the
z.ai development sandbox) the routes automatically boot the local bun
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
  bun mini-service is only a sandbox fallback, so no subprocesses are needed on hosts.
- **AI path**: `z-ai-web-dev-sdk` is used when available (z.ai sandbox); anywhere else
  the app uses any OpenAI-compatible endpoint configured via `AI_API_KEY`.
- **Runtime**: `npm start` runs the Next.js standalone server with plain Node and
  honours `PORT` / `HOSTNAME` (Render, Railway, Fly, Heroku, K8s all set `PORT`).
- **Database**: `db.ts` resolves SQLite automatically (`db/custom.db`); no `.env`
  required to boot.

| Platform | How | Notes |
| --- | --- | --- |
| Docker / K8s / Fly.io / Coolify | `docker build -t aeroguard-ai . && docker run -p 3000:3000 aeroguard-ai` | mount a volume on `/app/db` to persist family data |
| Render | Blueprint in `render.yaml` (New → Blueprint → this repo) | set `AI_API_KEY` in the dashboard for AI features |
| Railway / Heroku / VPS (Node 20.9+) | `npm install && npm run build && npm start` | `PORT` is picked up automatically |
| Vercel | Import repo (Next.js auto-detected) | serverless: use a hosted DB instead of SQLite for the family feature (or accept ephemeral data); set `AI_API_KEY` for AI/voice |
| z.ai sandbox | `npm run dev` | unchanged — bun fallback handles the restricted network |

### Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | no | SQLite `file:` URL; defaults to `<project>/db/custom.db` |
| `AI_API_KEY` | no | any OpenAI-compatible key → enables AI chat, briefing, voice (alias `OPENAI_API_KEY`) |
| `AI_BASE_URL` | no | provider base URL (default `https://api.openai.com/v1`; alias `OPENAI_BASE_URL`) |
| `AI_MODEL` | no | chat model (default `gpt-4o-mini`; alias `OPENAI_MODEL`) |
| `AI_ASR_MODEL` | no | speech-to-text model (default `whisper-1`) |
| `AIR_SERVICE_URL` | no | proxy air data to an externally hosted mini-service |
| `PORT` / `HOSTNAME` | no | standalone server binding (auto-set by most platforms) |

Without `AI_API_KEY` the app stays fully usable: AERO chat and the daily briefing
fall back to deterministic, AQI-based guidance, and voice input returns a clear
"not configured" message. Air data itself needs **no keys at all** — Open-Meteo is
free and keyless.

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
3. **Compare** — 48 cities ranked live, Δ vs your location, most polluted / cleanest,
   your rank, filter.
4. **Health** — mask/ventilation/outdoor policy, family risk radar with editable
   members (age group, conditions, outdoor-hours slider), cigarette exposure per member,
   36-hour activity planner.
5. **Insights** — full AI briefing (copy button), situation room, next-24 h decoded,
   weekly signature, CPCB cheat-sheet.
6. **Global** — location command bar (recents, 48 cities, any-place search, GPS),
   threshold alerts with browser notifications, share card, voice chat, dark/light.
