# Deployment guide — Vercel + Turso + Telegram

The exact, ordered setup for the live deployment. Every secret stays in the
platform dashboards or `.env.local` (git-ignored) — never in the repository.

## 1. Database (Turso — persistent, survives redeploys)

AeroGuard stores accounts, family profiles, saved places, Telegram links and
the served air-data cache. On serverless a local SQLite file is ephemeral, so
production uses hosted Turso (libSQL). The app reads the canonical names the
Turso integration injects on Vercel:

```
TURSO_DATABASE_URL     libsql://<db>-<org>-<region>.turso.io
TURSO_AUTH_TOKEN       <read-write JWT>
```

These two names are the ONLY credential pair the app reads — no
`DATABASE_URL` / `DATABASE_AUTH_TOKEN` / `LIBSQL_*` alias exists anymore
(v4.10 retired them all). A stray `file:`-style URL can never silently
downgrade a deployment that has a working hosted database — `/health` reports the resolved target as
`dbTarget.kind: "turso-remote"` so the situation is never silent.

Setup:

```bash
npm i -g @turso/cli
turso auth signup
turso db create aeroguard --location aps-south1   # Mumbai
turso db show aeroguard --url                     # → TURSO_DATABASE_URL
turso db tokens create aeroguard                  # → TURSO_AUTH_TOKEN
node scripts/turso-push.mjs                       # apply + verify schema (idempotent)
```

Vercel: **Settings → Integrations → Turso → Add Integration** — the two
variables appear as System Environment Variables for every environment.
Branch databases created per-preview are detected and refused, which is what
fixed the "all users vanish after every deploy" class of bug.

## 2. Function region — Mumbai (bom1)

**Settings → Functions Region → Mumbai (bom1)**: the database lives in
`aps-south1`, so same-region calls cut round-trip latency to single-digit
milliseconds, and the AI provider is reachable from India. Since v4.11 the
region is ALSO pinned in `vercel.json` (`"regions": ["bom1"]`), so a fresh
import lands in the right region without touching the dashboard.

**After the first deploy, check `/health` → `dbTarget`:** if `host` starts
with `dpl-`, production is on a PER-DEPLOYMENT BRANCH database (data wiped on
every redeploy). Fix: point the Turso integration's Production environment at
the main database, or add `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` manually
in Settings → Environment Variables, then redeploy. `/health` prints this
exact fix in its warning field.

**Edge caching (v4.11):** the public, place-derived GETs
(`/api/air-quality`, `/api/compare`, `/api/geocode`) send
`Cache-Control: public, s-maxage=…, stale-while-revalidate=…` — Vercel's CDN
answers repeat loads of the same place in milliseconds across all instances
and cold starts. Soft/hard refresh requests are `no-store` and always reach
the function. Do not add `s-maxage` to any endpoint that reads a session
cookie.

## 3. Secrets (Settings → Environment Variables → Production)

| Variable | Required | Purpose |
|---|---|---|
| `AUTH_SECRET` | yes | Signs sessions; derives the AES-256-GCM field key (`openssl rand -base64 32`) |
| `GEMINI_API_KEY` | for AI | Chat, briefings, insights, voice, bot discussion — model auto-negotiated |
| `CRON_SECRET` | recommended | Guards `/api/cron/*` (Bearer header or `?key=`) |
| `TELEGRAM_BOT_TOKEN` | for the bot | From @BotFather → /newbot |
| `TELEGRAM_WEBHOOK_SECRET` | recommended | Telegram signs every webhook call with it |
| `DATA_GOV_IN_API_KEY` | optional | Higher data.gov.in limits (the public sample key works without it) |
| `TELEGRAM_CHAT_ID` | optional | Deployment-wide default alert chat |

Nothing else is required — air data needs no key at all.

## 4. Telegram — zero-touch activation

The webhook is **self-registering**: the first `GET /api/telegram/webhook`
(and then once per day) asserts the registration with Telegram's `setWebhook`,
passing `TELEGRAM_WEBHOOK_SECRET` as the signing secret. Deploy, open
`https://<app>.vercel.app/api/telegram/webhook` once, and the bot is live.

Verification:

```bash
curl https://<app>/api/telegram/webhook
# → {"ok":true,"token":"configured","webhook":{...registered...}}
```

Then in Telegram: `/start` → onboarding; `/location <your area>` → home;
`aqi abhi kaisa hai?` → live CPCB reading. See `docs/telegram-bot.md`.

## 5. Scheduler

Two Vercel crons drive everything (UTC; Vercel sends
`Authorization: Bearer $CRON_SECRET` automatically):

| Path | Schedule (UTC) | Job |
|---|---|---|
| `/api/cron/prefetch` | `30 0 * * *` (05:30 IST) | Cold-start warm-up of stored air data |
| `/api/cron/weekly-digest` | `30 3 * * 0` (Sun 08:30 IST) | Sunday weekly report per connected chat |

Everything else — the 12-minute staggered air-data refresh, AI briefings,
AI verdicts, threshold + predictive Telegram alerts — runs inside
`/api/cron/tick`, which the deployment calls internally on its own cadence and
external pingers may also call (`Authorization: Bearer $CRON_SECRET` or
`?key=$CRON_SECRET`). Every tick is idempotent: cooldowns and in-flight locks
prevent double work, verified by the E2E harness.

## 6. Verification checklist

```bash
curl https://<app>/health
#   "db":"ok", "dbTarget":{"kind":"turso-remote"}, ai provider reported
curl "https://<app>/api/air-quality?lat=28.63&lon=77.42"
#   source + aqiBasis (windows, coverage, stationInRange) present
curl https://<app>/api/telegram/webhook
#   ok:true, webhook registered
```

## 7. Redeploys

Turso persists accounts, links, alert settings and the served cache; redeploys
keep user data. Cold starts are safe: schema checks are idempotent and the
background refresher warms the data store every few minutes.
