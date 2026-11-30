# RESTART_CONTEXT — pick the project back up in one read

Everything a future session (or a new maintainer) needs to continue this
project without re-deriving it. Last updated: **v4.11.0, 2026-12-01**.

---

## 1. What this project is

**AeroGuard AI** — India's air quality command center. The submission for
**H2S Air Mitra 2026, Challenge 6** (urban air quality assistant). Live at
`https://h2-s-air-mitra-2026.vercel.app/`, source at
`https://github.com/K-dubey09/aero` (single branch `main`, branch-protected).

- Owner / author of record: **Kushagra Dubey** (`kushagradubey5002@gmail.com`)
  — commit author identity used for every release commit.
- Stack: Next.js 16 (App Router, one deployment = UI + API + scheduler),
  React 19, TypeScript strict, Tailwind 4, Prisma + libSQL adapter on
  **Turso** (Mumbai), **Upstash Redis** (shared cache + rate limits, v4.9),
  on-device SLM (SmolLM2-135M via @huggingface/transformers + ONNX) with a
  triggered RAG store, Telegram bot, PWA push alerts.
- Data: CPCB CAAQMS feed (data.gov.in, station-first ground truth) +
  Open-Meteo (CAMS model + weather), all through the app's own backend store
  — no surface ever touches an upstream directly.

## 2. Current state (what shipped when)

| Version | What it established |
|---|---|
| 4.5.x | Quality system: strict CI, benchmarks, deployment docs |
| 4.6.0 | Audit hardening: fail-closed auth, distributed rate limits, SLM cold guard, real-inference CI, axe a11y, load gates |
| 4.7.0 | Data integrity: rank-by-value (`rankFor`), atomic compare snapshot, IST timestamps, CHANGELOG extracted |
| 4.8.x | Cross-surface consistency locked by CI; final audit |
| **4.9.0** | **The data plane: three-tier cache (memory → Upstash Redis → Turso) with delta writes, user-cache policy, env-parity CI gate** |
| 4.10.0 | DB-first write order locked in code; TURSO_* canonical credential pair; cross-surface divergence ended |
| **4.11.0** | **Private-by-owner AI: per-user family vector clusters + owner-scoped retrieval (SQL + ranker) + guard rails (input/content/scope/output) + cross-user cache-leak closure; speed: bom1 region, CDN edge cache on public GETs, CPCB negative cache; AUTH_SECRET / GEMINI_API_KEY canonicalised** |

Submission context: the hack2skill window ran 2026-11-16 → 2026-11-29 IST
with a limited number of "commit/submit" attempts; the challenge scoring used
automated rubric graders over the repo + live deployment. Keep repo size
< 10 MB and CI green on `main` at all times.

## 3. The v4.9/v4.10 data plane (the newest architecture decision)

Read path (top-down, promote upward, write down into all tiers):

```
L1 process memory (per instance)
L2 Upstash Redis  — aero:cache:data:* EX 900s (AQI/rank/prediction 10-15 min)
                    aero:cache:data:geo:* EX 86400s · aero:u:<uid>:* EX 86400s
L3 Turso DataCache — permanent source of truth (hash column → delta writes)
upstream CPCB/CAMS — only cold miss, TTL expiry or Hard Refresh
```

- `src/lib/redis.ts` — SDK-free Upstash REST client (pipeline POST, 2.5 s
  timeout, fail-soft, warn-once, status for /api/ai-status).
- `src/lib/kv-cache.ts` — the tier engine (`bindKvStore` + `bindRedisStore`,
  `kvServe`/`kvRefresh`, 60 s broken-cooldown recovery, kvStats).
- `src/lib/data-store.ts` — binds both stores; TTL map lives here
  (`REDIS_TTL_AIR_SEC` etc.); `bindDataPlane()` for diagnostics.
- `src/lib/data-delta.ts` — the atomic hash-guarded upsert (change-only DB
  writes; RAG re-embeds follow real change).
- **v4.10 WRITE ORDER (do not undo):** `kvRefresh` and the `kvServe` cold
  path commit the DATABASE first (`await dbPut` → the delta upsert fires the
  RAG trigger), THEN overwrite Redis. The change is real at DB commit; the
  DB-to-Redis window never blocks a reader. Locked by the "RESILIENT ORDER"
  tests in `tests/unit/kv-cache-redis.test.ts`.
- **v4.10 CONSISTENCY LOCK:** compare model rows go through the SAME
  `cpcbWindowed` basis as the dashboard snapshot (a live audit caught the
  grid reading raw instantaneous CAMS: 325 dashboard vs 371 compare at the
  same coordinate). `/api/compare` parses user coords only through
  `parseUserPoint` — never `Number(null)`, which invented a phantom (0,0)
  user with a bogus rank and cached a fake place.
- `src/lib/user-cache.ts` — user-data policy: DB is source of truth, 24 h
  Redis TTL, write-through on mutation, hard-refresh bypasses the cache,
  ciphertext-only values.
- **v4.11 PRIVACY (do not undo):** `family-note` RAG chunks are PRIVATE kind
  rows (scope `user:<uid>`), refreshed ONLY from the family CRUD route; the
  member name never enters an embedding (de-identified vector text; the
  context line rides beside it AES-encrypted and is decrypted only for the
  owner). `ragRetrieve` filters private kinds by owner in SQL AND `rankRows`
  re-checks (`ownerScope`). Personalised answers are persisted with
  `ownerUid`; the chat first-turn cache key carries a per-account dimension.
- **v4.11 GUARD RAILS (do not undo):** `src/lib/guardrails.ts` — sanitize
  every user message before any prompt (web + Telegram), sanitize every
  stored string before it enters a prompt (RAG bodies, tool results), scrub
  every composed answer for cross-user identifiers. Pure functions, 13 tests.
- **v4.11 SPEED:** `vercel.json` pins `regions: ["bom1"]` (functions next to
  the ap-south-1 DB); public place-derived GETs carry CDN `s-maxage` +
  `stale-while-revalidate` (refresh modes stay `no-store`); a failed data.gov.in
  attempt is negatively cached 10 min so cold fetches skip the doomed timeout
  chain. Env names canonical: `AUTH_SECRET`, `GEMINI_API_KEY` — no aliases.
- Wired into: `/api/air-quality`, `/api/compare`, `/api/geocode` (via
  data-store), `/api/family`, `/api/locations`, `user-settings.ts` (agent
  settings). Rate limiter reuses `redis.ts` (`aero:rl:*` keys).

## 4. How to run + verify (the full checklist)

```bash
npm ci                     # postinstall runs prisma generate
npm run lint -- --max-warnings 0     # zero warnings gate
npx tsc --noEmit                     # strict typecheck
npm run verify:env                   # env-var parity gate (59 vars)
npm test                             # 449 unit tests
npm run coverage                     # + c8 floors 65/70/70
TURSO_DATABASE_URL="file:/tmp/x.db" npm run build   # production build
TURSO_DATABASE_URL="file:/tmp/x.db" npm start        # standalone server on :3000

# the v4.9 data-plane live matrix:
node scripts/mock-upstash.mjs        # mock Upstash REST on :9375 (has /__flush /__dump /__stats)
UPSTASH_REDIS_REST_URL=http://127.0.0.1:9375 UPSTASH_REDIS_REST_TOKEN=local \
TURSO_DATABASE_URL="file:/tmp/x.db" npm start
#   curl :3000/api/air-quality?city=delhi          → cold (~1-2 s, lands in Redis)
#   curl :3000/api/ai-status                       → dataCache.redis = 'ok'
#   curl :9375/__dump                              → aero:cache:data:* ttl ≈ 900
#   warm read again                                → ~10 ms
#   curl :9375/__flush + restart the server        → Turso answers, Redis repopulates
#   kill the mock + fresh server                   → fail-soft, still answers
```

All CI jobs (7, blocking, no continue-on-error): lint 0/0 + typecheck +
env-parity + audits · unit tests Node 22/24 + coverage floors · build + E2E
harness + agent harness + load smoke · REAL SLM inference · axe-core a11y ·
gitleaks. GitHub Actions is the only truth — re-run green before any release.

## 5. Decisions a newcomer must not undo

1. **Fail-soft everywhere in the cache tiers.** A dead Redis/DB/upstream
   degrades speed, never availability. Never "fix" an added `catch` — it is
   the contract (see SECURITY.md).
2. **User data ≠ air data.** User rows are written ONLY by user mutations;
   hard refresh on user data re-reads the DB (air data hard refresh re-pulls
   the upstream). Air keys: 10–15 min TTL. User keys: 24 h. Do not swap them.
3. **Ciphertext-only in Redis.** The user-cache stores rows exactly as the DB
   stores them (AES-256-GCM); decryption happens at serve time.
4. **Delta writes stay atomic.** The hash guard lives INSIDE the SQL
   statement (race-free); do not replace it with read-then-write.
5. **One read path per surface.** Dashboard, compare, chat, Telegram all pull
   through `data-store` — guarded by `tests/unit/compare-consistency.test.ts`.
6. **Strict gates stay strict.** `--max-warnings 0`, no `any`, no non-null
   assertions, coverage floors, env-parity. Zero continue-on-error in CI.
7. **Repo hygiene**: secrets only in platform env vars; `.env*` git-ignored;
   gitleaks over full history; repo < 10 MB.

## 6. Environment variables (the ones that matter)

- `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` — the ONLY database credential
  pair (v4.10 retired every `DATABASE_*` / `LIBSQL_*` alias). A remote URL
  always wins over a `file:` URL.
- `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` — the shared cache
  tier + deployment-wide rate limits (optional; fail-soft without).
- `AUTH_SECRET` (required in prod, fail-closed; the ONLY auth secret name —
  the `NEXTAUTH_SECRET` alias was retired in v4.11), `CRON_SECRET`,
  `TELEGRAM_BOT_TOKEN` (+ optional `TELEGRAM_WEBHOOK_SECRET`),
  `GEMINI_API_KEY` (optional; SLM answers without it; the ONLY Gemini name —
  `GOOGLE_*` aliases retired in v4.11), `DATA_GOV_IN_API_KEY`
  (optional; documented public sample key works).
- Full list with setup instructions: `.env.example` (parity-enforced by CI).

## 7. Known pitfalls (learned the hard way)

- **`libsql` + Hrana reports numeric columns as REAL** — the DataCache/AiCache
  timestamps are TEXT ISO strings on purpose. Do not "optimize" them back to
  INTEGER.
- **Vercel + Turso integration injects per-deployment branch DBs** (`dpl-*`
  hosts) that wipe on every redeploy — set `TURSO_DATABASE_URL` +
  `TURSO_AUTH_TOKEN` at the MAIN database in Vercel → Settings → Environment
  Variables; `/health` reports the resolved target and warns loudly.
- **Open-Meteo rate-limits shared egress IPs** (HTTP 429) and data.gov.in is
  blocked from some sandboxes — upstream fetchers retry
  (`fetchJsonWithRetry`); CPCB failures are fail-soft everywhere. In CI the
  network is clean; locally use retries before suspecting the app.
- **Local dev on a fresh clone**: `TURSO_DATABASE_URL="file:../db/custom.db"`
  for Prisma CLI (`db:push`); the app auto-resolves `db/custom.db` otherwise.
- **Serverless ≠ persistent**: the refresher runs only on long-running hosts;
  on Vercel the caches are kept warm by SWR reads + the twice-daily cron
  prefetch. That is why the Redis tier matters — it is the shared warm tier.
- **The submission scoring favored visible artifacts**: keep README top fold
  user-facing, keep the demo video linked, keep CI badges green.

## 8. Release checklist (per version)

1. `package.json` version bump (single source of truth → `/health`).
2. `CHANGELOG.md` entry — what changed and WHY (post-mortem style).
3. README touch-ups if architecture/UX changed; keep the challenge
   traceability table accurate.
4. All gates green locally (§4), then push to `main` as
   `KUSHAGRA DUBEY <kushagradubey5002@gmail.com>`; wait for all 7 CI jobs +
   Vercel deployment; verify `/health` + `/api/ai-status` live.
5. Tag the release (`git tag vX.Y.Z && git push origin vX.Y.Z`) if the change
   is user-visible.
