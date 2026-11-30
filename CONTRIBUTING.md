# Contributing to AeroGuard AI

This document is the **contract for every change** that reaches `main`. Nothing
merges — and nothing should be pushed — without clearing every gate below. The
rules exist so the codebase stays modular, verifiable and honest: a reader can
trust the README, the judges can trust the tests, and CI cannot be talked
into a green light.

---

## 1. Repository rules (hard, non-negotiable)

| Rule | Why |
|---|---|
| One branch: `main`. Working tree is always in sync before work starts | The submission is the branch; history is the audit trail |
| Repo < 10 MB, no model weights committed | The SLM/embedder download at runtime from the HF CDN — the repo ships code only |
| No secrets in code, ever. Canonical env names only: `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` (v4.10), `AUTH_SECRET`, `GEMINI_API_KEY` (v4.11) — each is the single name the code reads, matching the Vercel dashboard exactly (`scripts/verify-env.mjs` enforces the parity) | Secrets live in Vercel env vars; aliases caused the "users vanish on redeploy" bug once — never again |
| Every feature must work on the **single Vercel server** — no side services | AERO Local (SLM + RAG) runs in-process; one deployment serves web + Telegram |
| Reply path: every web/Telegram answer is composed by the on-device SLM tier or the deterministic engine — never a remote model | v4.4 architecture; the remote agent chain is an operator fallback only |

## 2. The required cycle (follow it in order, every time)

```
1. SYNC      git fetch origin main && git reset --hard origin/main
             (never start from a stale tree — verify with git status)
2. WORK      small, single-purpose modules; pure logic in src/lib, UI in
             src/components, routes in src/app/api — no 700-line files
3. GATES     run every check in §3 locally — all must pass before push
4. PUSH      git push origin main — CI re-runs every gate on GitHub
5. VERIFY    watch the CI run + hit /health on the live deployment
```

## 3. Quality gates (all blocking, zero exceptions)

Run from the repo root after `npm ci`:

| # | Gate | Command | Pass condition |
|---|---|---|---|
| 1 | Lint | `npm run lint -- --max-warnings 0` | **0 errors AND 0 warnings** — the config has no warning-level rules; if you need an exception, write a justification comment next to the disabled rule |
| 2 | Typecheck | `npx tsc --noEmit` | 0 errors (the build also type-checks: `ignoreBuildErrors` is deliberately OFF) |
| 3 | Dependency audit | `npm audit --omit=dev --audit-level=high` | 0 high/critical vulnerabilities in production deps |
| 4 | Unit tests | `npm test` | all pass (315 as of v4.5.1) — add tests for every new pure helper |
| 5 | Production build | `npm run build` | succeeds; the postbuild copies the AI runtime deps into the standalone bundle (watch for the `[postbuild] copied onnxruntime-node native libs` line — a missing line means the SLM tier would break on the server) |
| 6 | E2E integrity | `node scripts/e2e-ai-check.mjs` | 46/46 checks green |
| 7 | E2E agent loop | `node scripts/e2e-agent-check.mjs` | PASS (boots the standalone server + mock Gemini; needs ports 3111/4545 free) — **now also a blocking CI job** |
| 8 | SLM smoke | `npm run smoke:slm` | embedder + SLM load, retrieval probe wins, grounded answer ships — **now also a blocking CI job (real inference, not mocked)** |
| 9 | Coverage floor | `npm run coverage` | c8: 65% lines / 70% branches / 70% functions (enforced in CI) |
| 10 | Load smoke | `node scripts/load-test.mjs` | zero 5xx at 25 concurrent users + RSS inside the container budget (enforced in CI) |
| 11 | Accessibility | `node scripts/a11y-check.mjs` | zero critical/serious axe violations, keyboard checks (enforced in CI; `npx playwright install chromium` first) |
| 9 | Repo hygiene | `git count-objects -vH` + `git status` | pack < 10 MB, tree clean, nothing untracked left behind |

## 4. Code standards (enforced by the strict ESLint config)

- **No `any`.** No non-null assertions (`!`) in `src/` — narrow with type
  predicates or guards instead (test files may assert on known fixtures).
- **No dead code.** Unused vars/imports/exports fail lint; `scripts/` may log
  to console, client code may not (server `console.log` is the observability
  channel for serverless).
- **Hooks rules are errors** — `exhaustive-deps` included; use refs/useCallback
  rather than suppressing.
- **Modularity rules (CI-enforced, not just review-enforced):**
  - one module = one job; ESLint ceilings fail the build on regression —
    no production file over 420 lines, no function over 320 lines, nesting
    depth ≤ 4 (`eslint.config.mjs`, scoped to `src/**`);
  - big engines are decomposed into focused packages behind stable facades —
    `air-data/` (snapshot · compare · geocode · http · cache), `agent/`
    (loop · tools · routing · memory), `telegram/`, `nlp/`, `ai/`,
    `local-ai/`, `scheduler/`, `db/` — existing import paths keep working;
  - the per-function cyclomatic-complexity ceiling (≤ 12) and the nesting
    depth ceiling (≤ 4) are the next contract steps: they are currently
    documented, not enforced, because the SSE frame parsers and the
    command-dispatcher switches need a deliberate flattening first;
  - shared logic lives in `src/lib` and is unit-tested;
  - no new cross-layer imports (UI never imports Prisma; routes never render).
- **Comments explain WHY**, never what. Every workaround carries the reason
  and the fix condition.

## 5. Branch protection (enforced on GitHub)

`main` is protected: the CI checks `Lint (0/0) + Typecheck + Audit`,
`Unit tests (Node 22)`, `Unit tests (Node 24)` and
`Build + E2E integrity harness` are **required status checks** — no merge or
collaborator push lands without them green. Force pushes and branch deletion
are disabled; linear history is required. The repository owner may push
directly (admin bypass) — but MUST still clear §3 locally first; CI runs on
every push and a red run invalidates the commit for submission.

## 6. Architecture map (where things live — keep it true)

```
src/
  app/
    page.tsx                 dashboard shell (tabs, providers)
    api/chat/route.ts        web copilot SSE (harness → SLM → gate)
    api/asr, ai-status, …    voice, diagnostics, cron, telegram webhook
  components/
    airq/                    feature views (dashboard, forecast, compare,
                             insights, health, chat-panel, share-dialog …)
    ui/                      shadcn primitives ONLY — dead ones are deleted
  lib/
    aqi.ts                   pure CPCB NAQI engine (breakpoints, rankFor, istClock)
    air-data/                snapshot · compare · geocode · http · cache
    data-store.ts            one read path: two-tier kv-cache over air-data
    agent/                   one tool-using brain, both surfaces (loop · tools)
    local-ai/ / local-brain.ts   on-device SLM tier (≤150 MB) + composer
    rag.ts / rag-core.ts     event-triggered RAG over our own DB
    nlp/                     deterministic 30+ intent engine (facade: nlp-chat.ts)
    cpcb/ · cpcb-server.ts   official feed parsers + city-scoped feed cache
    alerts.ts / scheduler/   predictive alerts + cron jobs
    db/ · crypto.ts          Turso/Prisma + AES-256-GCM field encryption
tests/unit/                  every pure helper, mirrored 1:1 by file name
scripts/                     e2e harnesses, smoke tests, build tooling
.github/workflows/ci.yml     the gates, as CI runs them
```

## 7. Release discipline

- Bump the version in `package.json` (semver; quality-only changes = patch).
- Update the README "What's new" section **only with facts proven by the
  gates** — never claim a number the tests don't produce.
- Keep the docs (`README.md`, `docs/*.md`) consistent with the code; a stale
  claim is a bug.
