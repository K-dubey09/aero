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
- The hosted database is addressed by its integration names
  (`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`) — a stray local `file:` URL can
  never silently downgrade production storage.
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

**AI-specific safety**
- Every generative reply (on-device SLM tier) must pass a grounding gate —
  no invented numbers, category echoed, advice direction preserved — before
  release; anything unverifiable falls back to the deterministic composer,
  so the assistant cannot hallucinate past its own database.
- Family health profiles are never embedded or exposed to the model; tool
  writes are guarded, clamped and confirmed with real values.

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
