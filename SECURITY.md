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
  each one and `.env.local` is git-ignored.
- The hosted database is addressed by its integration names
  (`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`) — a stray local `file:` URL can
  never silently downgrade production storage.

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
