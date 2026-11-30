# PROCESS — how AeroGuard ships, and what every merge must clear

This repository has exactly one long-lived branch: **`main`**. The branch is
protected: **no pull request merges without every required check passing**,
the branch must be up to date, history stays linear, and force pushes and
deletions are refused. This document describes the whole process — the daily
cycle, the gates, the protection rules, and how releases and the deployment
happen. The short version of the contract lives in
[`CONTRIBUTING.md`](CONTRIBUTING.md); this file is the operating manual.

---

## 1. Branch protection (what GitHub enforces on `main`)

| Rule | Setting | Why |
|---|---|---|
| Required status checks | `Lint (0/0) + Typecheck + Audit`, `Unit tests (Node 22)`, `Unit tests (Node 24)`, `Build + E2E integrity harness` | The four CI jobs in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) are the merge gate — a red run blocks the branch |
| Strict up-to-date branch | ON | A PR made against an outdated `main` cannot merge before it re-runs on the newest commit — no "it passed last week" merges |
| Include administrators | OFF — by design, not oversight | The challenge requires a **single branch**, so work lands via direct pushes; checks can only pre-exist on a PR. Administrator bypass is what keeps the one-branch workflow possible — every push still re-runs all four checks on GitHub, and a red run means the deployment must not ship and the fix lands immediately |
| Linear history | ON | No merge commits: every change lands as a fast-forward — the history stays a readable audit trail |
| No force pushes / deletions | ON | The history is immutable — nothing can be rewritten or destroyed after the fact |
| Single branch | `main` only | The submission is the branch; the working tree is the staging area |

The checks themselves:

| Check | What it proves |
|---|---|
| **Lint (0/0) + Typecheck + Env parity + Audit** | `eslint . --max-warnings 0` (zero errors **and** zero warnings), `tsc --noEmit` (strict, incl. `noImplicitAny`), `npm run verify:env` (every runtime env var documented in `.env.example` — v4.9), `npm audit --omit=dev --audit-level=high` (production deps) **and** `npm audit --audit-level=critical` (all deps incl. dev) |
| **Unit tests (Node 22)** | the full unit suite + a **c8 coverage floor** (65% lines / 70% branches / 70% functions) passes on Node 22 |
| **Unit tests (Node 24)** | the same suite + coverage floor on Node 24 — no version-specific behaviour slips in |
| **Build + E2E integrity harness** | the production (standalone) build compiles **and** the 46-check end-to-end harness boots that exact build (streaming chat, grounding gates, Telegram webhook, scheduler tick, digest gating, health) **and** the agent-loop harness walks real tool round-trips **and** a 25-user load smoke reports ZERO 5xx inside the RSS budget |
| **Local SLM smoke (real inference)** | the ACTUAL on-device model is downloaded and run in CI — a grounded answer ships from a real inference, not a mock (the audits' biggest verification gap, closed in v4.6) |
| **Accessibility (axe-core)** | the rendered DOM is audited across light/dark × mobile/desktop with zero critical/serious WCAG A/AA violations, plus keyboard checks (skip link first tab stop, dialog focus + Escape) |
| **Secret scanning (gitleaks)** | the full git history and every diff are scanned for accidental tokens/secrets |

There is **no `continue-on-error`** anywhere in CI, no workflow is
skippable, and warnings are errors. If a check is red, the branch is closed
for pushes until it is green.

## 2. The working cycle (every change, in order)

```
1. SYNC      git fetch origin main && git reset --hard origin/main
             (never start from a stale tree — git status must be clean)
2. WORK      small single-purpose modules; pure logic in src/lib, UI in
             src/components, routes in src/app/api; every new pure helper
             gets a unit test in the same change; any UI claim that puts
             two numbers next to each other must trace to ONE snapshot
             (see README "Data integrity & consistency" — ranks by value
             via rankFor, never by id-matching a list position)
3. GATES     run every gate in §3 locally — all green before pushing
4. PUSH      git push origin main — CI re-runs every gate on GitHub
5. VERIFY    watch the CI run; then hit GET /health on the live deployment
             ("db":"ok", local SLM tier loaded) and exercise the changed
             surface on the deployed app
```

## 3. Local gates (identical to CI — run them before pushing)

| # | Gate | Command | Pass condition |
|---|---|---|---|
| 1 | Lint | `npm run lint -- --max-warnings 0` | 0 errors, 0 warnings |
| 2 | Typecheck | `npx tsc --noEmit` | 0 errors |
| 3 | Env parity | `npm run verify:env` | every runtime env var documented in `.env.example` (v4.9) |
| 4 | Audit | `npm audit --omit=dev --audit-level=high` | 0 high/critical |
| 5 | Unit tests | `npm test` (or `npm run coverage` for the c8 floor) | all pass (439 as of v4.9.0) |
| 6 | Build | `npm run build` | standalone build + postbuild materialisation logs present |
| 7 | E2E integrity | `node scripts/e2e-ai-check.mjs` | 46/46 checks |
| 8 | E2E agent loop | `node scripts/e2e-agent-check.mjs` | PASS |
| 9 | SLM smoke (network) | `npm run smoke:slm` | embedder + SLM load; grounded answer ships (real inference) |
| 10 | Load smoke | `node scripts/load-test.mjs` | zero 5xx at 25 concurrent users, RSS inside the container budget |
| 11 | Accessibility | `node scripts/a11y-check.mjs` | zero critical/serious axe violations across themes/viewports |
| 12 | Data plane live (optional, v4.9) | `node scripts/mock-upstash.mjs` + `npm start` with `UPSTASH_REDIS_REST_URL` | `/api/ai-status` shows `redis: 'ok'`; `/__dump` holds `aero:cache:*` with TTL ≈ 900 s |
| 13 | Hygiene | `git count-objects -vH` | pack < 10 MB, clean tree, no stray files |

## 4. Commit discipline

- **One logical change per commit**, message names the behaviour, not the
  file list (e.g. `v4.5.0 — quality system: strict gates, modular code,
  verified in-server SLM`).
- **Never commit secrets.** Real env names only:
  `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` — the only database credential
  pair the app reads (v4.10 retired every `DATABASE_*` / `LIBSQL_*` alias).
  Secrets live in platform env vars; `.env.local` is git-ignored and
  `.env.example` documents every variable.
- **Never commit model weights.** The SLM and embedder download at runtime
  from the HF CDN; the repo stays under 10 MB.
- Commits are pushed to `main` only after the local gates are green, and CI
  re-verifies everything on GitHub.

## 5. Versioning and releases

- `package.json` version follows semver: breaking API/behaviour → major,
  features → minor, fixes → patch.
- Each shipped milestone gets a git tag (`v4.5.0`, …) and
  [`CHANGELOG.md`](CHANGELOG.md) records what changed and why — the README
  keeps only the data-integrity contract and feature documentation.
- Release assets (demo video, project report) are attached to GitHub
  releases — never committed to the branch (keeps the repo small).

## 6. Deployment (one artifact, two shipped targets)

- `main` is what Vercel deploys — the branch protection is therefore also the
  deployment gate: production runs exactly what CI verified.
- One Next.js server serves the dashboard, every API route, the Telegram bot
  and the on-device SLM tier. There are no side services.
- The **same standalone build** also runs as a **persistent container**:
  [`Dockerfile`](Dockerfile) (multi-stage, node:22-slim) for any host and
  [`render.yaml`](render.yaml) for a one-click Render Blueprint. Serverless
  freezes idle lambdas (one-time cold cost: process init + SLM load, measured
  12.4 s); a persistent container never freezes — pick it when zero-cold-start
  latency or an always-on Telegram bot matters more than zero-ops scaling.
- After every deploy: `GET /health` must report `"db":"ok"` and the local AI
  tier loaded; the Telegram webhook self-registers on first contact.
- The scheduler (cron routes) is secret-gated (`CRON_SECRET`); the Telegram
  webhook validates Telegram's signing secret.
- **Live performance evidence:** cold/warm p50/p95 for `/health` and
  `/api/chat` are measured against the deployed URL with
  `node scripts/bench-prod.mjs` (the app's own rate limits respected) and
  published in the README's "Production performance" section — re-run it
  after any change that touches the AI path or the build.

## 7. Dependency and security process

- Dependencies stay **current majors**, pinned exactly for the Prisma trio
  (`prisma`, `@prisma/client`, `@prisma/adapter-libsql` — the vulnerability-
  free 6.12 line); the CLI lives in devDependencies.
- `npm audit --omit=dev --audit-level=high` is a blocking check in CI.
- Security policy and the implemented protections: [`SECURITY.md`](SECURITY.md).
- Reported vulnerabilities: open a GitHub issue or email the owner; the fix
  follows this same gate process (no exception merges).

## 8. Evaluation submission checklist

Before (re)submitting the repository link, confirm all of the following:

1. `main` is green on every required check (branch protection proves it).
2. The repo is **public**, **single-branch**, **< 10 MB** —
   `git count-objects -vH` and the GitHub size indicator.
3. No secrets, no model weights, no `.env.local` in history.
4. README states the vertical, the approach and logic, how the solution
   works, and the assumptions — plus **measured production performance**
   (cold/warm p50/p95) and when to deploy which target (Vercel vs Render/Docker).
5. The deployed link is live and `/health` is healthy.
6. The version reported by `/health` matches `package.json` (single source of
   truth — `src/lib/app-version.ts` reads it; no hardcoded copies anywhere).
