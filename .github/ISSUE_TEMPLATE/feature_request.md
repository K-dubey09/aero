---
name: Feature request
about: Propose an improvement — what it solves and why it fits the project
title: "[feature] "
labels: ["enhancement"]
assignees: []
---

**The problem it solves**

What can't a user of AeroGuard do today? Describe it from the user's point of
view (a family member in Ghaziabad checking whether the evening walk is safe,
a Telegram user on a metered connection, …).

**The proposal**

What should happen instead? Keep it concrete: the surface (dashboard, compare,
chat, Telegram), the data involved, and what the UI should show.

**Why it fits**

How does it map onto the Challenge 6 brief (live CPCB AQI, forecasts, family
health profiles, multilingual guidance, alerts)? What replaces it today —
even if awkwardly?

**Constraints to respect**

- Data flows through the backend data plane (`data-store`) — new surfaces
  must not fetch upstreams directly
- Personal data stays AES-256-GCM encrypted at rest; nothing plaintext enters
  the shared cache
- Strict gates stay strict (lint 0/0, coverage floors, env-var parity)
- Accessibility: WCAG AA contrast and keyboard operability are CI-enforced

**Alternatives considered**

Any other approaches and why you prefer this one.

**Checklist**

- [ ] I checked [existing issues](../../issues) for a duplicate
