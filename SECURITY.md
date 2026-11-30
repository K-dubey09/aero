# Security Policy

## Supported version

Only the latest commit on `main` (the deployed Vercel build) receives
security fixes. `main` is protected — every change passes lint, typecheck,
dependency audit, unit tests on two Node versions and the end-to-end
integrity harness before it lands.

## Reporting a vulnerability

Please open a GitHub issue describing the problem and a concrete reproduction
(or email the repository owner). Do not include secrets or live credentials
in the report — none are stored in this repository by design. Fixes follow
the same gate process as any other change; no exception merges.

## Implemented protections

**Secrets handling**
- No secrets in code, logs or the repository — ever. Everything sensitive is
  a platform environment variable; [`.env.example`](.env.example) documents
  each one and `.env.local` is git-ignored. **Gitleaks scans every commit's
  history in CI** — an accidental token cannot land unnoticed.
- **Canonical credential names (v4.10/v4.11).** `TURSO_DATABASE_URL` /
  `TURSO_AUTH_TOKEN` are the only database pair, `AUTH_SECRET` the only auth
  secret, `GEMINI_API_KEY` the only Gemini credential, and
  `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` the only cache pair —
  each is the single name the code reads, matching the dashboard exactly
  (retired aliases can never resolve a stale or hidden key). A stray local
  `file:` URL can never silently downgrade production storage.
- **FAIL-CLOSED authentication (v4.6):** production refuses to authenticate
  while `AUTH_SECRET` is unset (the request-time guard in
  [`src/lib/crypto.ts`](src/lib/crypto.ts)) — a well-known fallback can never
  sign sessions or encrypt fields. The Telegram webhook returns 503 when its
  expected secret cannot be resolved (a database outage never switches
  authentication off); cron endpoints close (503) when `CRON_SECRET` is
  missing in production, and secrets travel ONLY in the `Authorization`
  header — the legacy `?key=` escape is dev/test-only.
- **Rate limiting is deployment-wide:** brute-force budgets on
  login/register/password-change are enforced through the SHARED
  Turso-backed fixed-window tier (atomic `INSERT … ON CONFLICT … RETURNING`)
  shared by every serverless instance, plus the per-instance memory tier and
  an optional Upstash tier — instance-hopping bursts are impossible.
- **Session revocation (v4.6):** every session token carries the account's
  `sessionVersion`; a password change bumps it, instantly invalidating every
  previously issued token for that account.

**Accounts and data at rest**
- Passwords are hashed with scrypt; sessions ride HMAC-signed cookies.
- Sensitive personal fields (family member names, health conditions, emails,
  channel endpoints) are encrypted at rest with AES-256-GCM, keyed from
  `AUTH_SECRET` — a database dump alone does not expose them.

**Attack surface**
- AI endpoints (`/api/chat`, `/ai-insights`, `/briefing`, `/asr`) are
  same-origin guarded — cross-site calls are refused with 403 before any
  model quota is spent — and rate-limited per account/IP through a
  database-backed limiter.
- The Telegram webhook validates Telegram's secret-token header and refuses
  unconfigured bots; cron/admin routes require
  `Authorization: Bearer $CRON_SECRET`.
- Security headers on every route: `X-Frame-Options`, `X-Content-Type-Options`,
  `Referrer-Policy`, `Permissions-Policy` (voice and geolocation stay
  `(self)` — the app never delegates them).
- Strict lint rules (`eqeqeq`, `no-empty`, `no-fallthrough`, no `any`, no
  non-null assertions) plus zero-warning enforcement keep unsafe patterns
  out; `npm audit` blocks high/critical production vulnerabilities.

**AI-specific safety (guard rails, v4.11)**
- Every generative reply (on-device SLM tier) must pass a grounding gate —
  no invented numbers, category echoed, advice direction preserved — before
  release; anything unverifiable falls back to the deterministic composer,
  so the assistant cannot hallucinate past its own database.
- **Prompt-injection guard rails on every path** ([`src/lib/guardrails.ts`](src/lib/guardrails.ts)):
  every user message (web + Telegram) is sanitised before any prompt is built
  (INPUT GUARD); every stored string — RAG chunk bodies, agent tool results —
  is neutralised before it enters a prompt, so indirect prompt injection
  planted in persisted text cannot speak as the system (CONTENT GUARD); and
  every composed answer is scrubbed for cross-user identifiers before it
  leaves the server (OUTPUT GUARD). Flagged events are logged server-side.
- **Per-owner family clusters in the vector store (v4.11).** Family profiles
  ARE embedded — but as private per-user clusters that ONLY the owner's
  authenticated context can retrieve: scope `user:<uid>`, filtered by owner in
  SQL AND again in the pure ranker; guests retrieve none. The member NAME
  never enters an embedding (the vector text is de-identified); the full
  context line rides beside the vector as AES-256-GCM ciphertext and is
  decrypted only at retrieval time, only for the matching owner. Personalised
  answers are cached and embedded owner-scoped, so one account's family data
  can never surface in another account's answer. The worst an injected
  question can achieve is to influence the ATTACKER'S OWN reply.
- Tool writes are guarded, clamped and confirmed with real values.

**The shared cache tier (Upstash Redis, v4.9)**
- **Ciphertext-only rule.** The Redis tier never holds plaintext personal
  data: family names/conditions/labels are cached exactly as stored in the
  database (AES-256-GCM ciphertext) and decrypted per request at serve time.
  Verified live — the plaintext never appears in a Redis value.
- **No secrets in the cache.** Keys are namespaced (`aero:cache:*` for air
  data, `aero:u:<uid>:*` for user data, `aero:rl:*` for rate-limit windows);
  values are app payloads and counters only — no tokens, no PII beyond what
  is already encrypted at rest.
- **Fail-soft by contract.** A missing, expiring or unreachable Redis can
  only cost speed, never correctness or availability: reads fall through to
  the database (the source of truth for user data), user mutations commit to
  the database FIRST and then update the cache, and the tier self-heals on a
  60 s recovery cooldown. The limiter's Redis tier fails OPEN by design.
- **Least-surface client.** The SDK-free REST client talks only to
  `UPSTASH_REDIS_REST_URL` over TLS with a bearer token, every command is
  time-boxed (2.5 s) and no response content is ever logged.
- **Env-var parity is CI-enforced** (`scripts/verify-env.mjs`): every runtime
  environment variable must stay documented in `.env.example`, so cache-tier
  credentials can never become tribal knowledge.

## Repository rules (standing policy)

- **Single branch, full gate.** All work lands on `main`; branch protection
  requires the seven-job CI gate (lint 0/0, typecheck, env parity, audits,
  unit matrix + coverage floors, build + E2E + agent + load harnesses, real
  SLM inference, accessibility, gitleaks) — no administrative merges except
  the documented operator bypass.
- **CODEOWNERS.** Every path is owned by the repository owner; accountability
  is explicit and machine-readable.
- **Dependabot** (npm + GitHub Actions, weekly, grouped) keeps the supply
  chain patched; the Prisma trio is pinned exactly by policy and never
  auto-bumped.
- **Secret scanning over full history** (gitleaks in CI) — an accidental
  token cannot land unnoticed.
- **Env-var parity** (`scripts/verify-env.mjs`) — every runtime env var must
  stay documented in `.env.example`; undocumented variables are how
  deployments silently misconfigure storage or caches.
- **No secrets in the repo, ever.** Real keys live only in the platform
  dashboards; `.env*` files are git-ignored.
- **Issue and PR templates** keep reports reproducible and diffs reviewable.

## Operational runbooks (v4.6)

**Encryption-key rotation (zero downtime)**
1. Generate a new key: `openssl rand -base64 48`.
2. Set `ENCRYPTION_KEY_CURRENT` to the NEW value and `ENCRYPTION_KEY_PREVIOUS`
   to the OLD master secret (the previous `AUTH_SECRET` value). Redeploy.
   New writes use the current key; old rows still decrypt via the previous
   key. Login lookups derive from `AUTH_SECRET`, so no account loses access.
3. Re-encrypt legacy rows under the new key with the idempotent migration:
   `TURSO_DATABASE_URL=… TURSO_AUTH_TOKEN=… ENCRYPTION_KEY_CURRENT=… node scripts/encrypt-legacy-fields.mjs`
   (it skips already-`v1.` rows, verifies every round-trip, stores a
   byte-exact backup per row and never logs plaintext).
4. Verify `/health` and a family-profile read; then remove
   `ENCRYPTION_KEY_PREVIOUS` in a later deploy once re-encryption is complete.
5. Rotating `AUTH_SECRET` itself invalidates every session (users sign in
   again) — acceptable for incident response; do it deliberately.

**Telegram webhook secret rotation**
- Env mode: set a new `TELEGRAM_WEBHOOK_SECRET`, redeploy, then call
  `GET /api/telegram/webhook` once — registration re-asserts with the new
  secret and Telegram starts sending the matching header.
- Auto mode: the secret lives in the database; re-register via the same
  endpoint (or flip the stored setting) — the route fails closed (503) any
  time the secret cannot be resolved, so a rotation window can never
  silently disable authentication.

**Cron secret**
- Set `CRON_SECRET` (32+ random chars) in the hosting environment. Vercel
  Cron sends the Bearer header automatically. Headerless pingers outside
  production may use `?key=`; production accepts the header only.
