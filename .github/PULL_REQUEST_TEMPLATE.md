<!--
  Every PR must land green: the four CI checks on main are blocking for
  everyone, including administrators (see PROCESS.md).
-->

## What and why

<!-- One logical change. Name the behaviour, link the issue if any. -->

## Gates checklist (CI re-verifies all of these)

- [ ] `npm run lint -- --max-warnings 0` — 0 errors, 0 warnings
- [ ] `npx tsc --noEmit` — 0 errors
- [ ] `npm audit --omit=dev --audit-level=high` — 0 high/critical
- [ ] `npm test` — all pass; new pure helpers are covered
- [ ] `npm run build` — standalone build + postbuild materialisation OK
- [ ] `node scripts/e2e-ai-check.mjs` — 46/46
- [ ] No secrets, no model weights, pack size still < 10 MB
- [ ] `main` was fetched/reset before this change; branch is up to date

## Notes for review

<!-- Anything a reviewer should look at closely, trade-offs made, docs updated (README/CONTRIBUTING/PROCESS) -->
