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
├── src/app/api/air-quality       proxies mini-service + enriches with analytics
├── src/app/api/compare           48-city batch snapshot (1 upstream call)
├── src/app/api/geocode           locality search (India-first ranking)
├── src/app/api/chat              AERO chat (z-ai SDK, grounded, Hinglish-aware)
├── src/app/api/briefing          cached AI daily briefing (1 h TTL per location)
├── src/app/api/asr               voice-to-text (z-ai SDK)
├── src/app/api/family            Prisma CRUD (SQLite)
└── mini-services/air-service     bun service (:3031) — owns all Open-Meteo calls + cache
    ├── /air-quality?city=|lat=,lon=    7 pollutants, weather, 288 h series, 12-day daily
    ├── /compare?ids=...                multi-location batch (comma-separated coords)
    └── /geocode?q=...                  geocoding proxy with smart retry
```

**Why a mini-service?** The app server's network is restricted to localhost; bun
reaches the Open-Meteo APIs, computes CPCB AQI and caches (10-min TTL for air data,
24 h for geocoding). Next.js routes proxy to `localhost:3031` with a self-healing
spawn.

## Run it

```bash
bun install
bun run db:push                       # Prisma → SQLite (family members)
bun run mini-services/air-service &   # or let the API route auto-start it
bun run dev                           # http://localhost:3000
```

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
