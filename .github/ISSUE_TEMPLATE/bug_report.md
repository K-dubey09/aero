---
name: Bug report
about: Something broke or behaves incorrectly — tell us what, where and how
title: "[bug] "
labels: ["bug"]
assignees: []
---

Thank you for reporting — please fill in every section so the bug is
reproducible from your text alone.

**What happened**

A clear, factual description of the wrong behaviour. If a number on screen is
wrong, include the number you saw, the number you expected, and the exact
time (IST) — AeroGuard's data is snapshot-based, so timing matters.

**Where**

- Page or surface: dashboard / compare / AERO chat / Telegram bot / alerts
- Deployment (if self-hosted): Vercel / Docker / Render / local `npm run dev`
- Browser or Telegram client (with version)

**Reproduction steps**

1. Go to …
2. Do …
3. See …

**Environment**

- Deployment URL (or "local")
- `/api/ai-status` output (safe to paste — it contains no secrets)
- Anything unusual about your setup (custom env vars, region, VPN…)

**Evidence**

Screenshots, the `/health` output, or console/network errors. For data
mismatches, please include both values plus their timestamps.

**Checklist**

- [ ] I checked [existing issues](../../issues) for a duplicate
- [ ] I redacted any credentials/tokens before pasting
