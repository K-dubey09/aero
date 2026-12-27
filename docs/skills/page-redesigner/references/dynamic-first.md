# Dynamic-first — the decision engine (Gate D, Gate F, Gate A)

The build mode is a decision made from the requirements, in this order: what the
content *does* (Gate D), what that implies the code should *be* (Gate F), and how
much motion the design *needs* (Gate A). Ask the user only the questions the gates
cannot answer themselves — each gate produces at most one question, and every default
chosen without an answer is disclosed in the final reply.

## Gate D — static vs dynamic

Classify the requirements first. Signals that force **dynamic**:

| Signal | Examples | Consequence |
| --- | --- | --- |
| Data changes while the user watches | prices, weather, AQI, metrics, feeds, availability | fetch + render from data; the HTML is a shell |
| Data is user-specific | accounts, orders, saved items, profiles | auth + per-user fetching |
| Server-side search / filter / sort / paginate | catalogs, logs, tables, maps | query state, debounced inputs, possibly server-side |
| Mutations (create/update/delete) | forms, checkout, editors, settings | POST/PATCH flows + optimistic or refetch strategy |
| Auth or roles | login, admin panels | route guards, token strategy |
| Real-time or notifications | chat, alerts, live scores | polling at minimum; WS/SSE when truly real-time |
| Large or growing datasets | >~50 items, or "more coming" | pagination/virtualization from day one |
| The user says "dynamic", "real data", "app", "dashboard", "live" | — | treat as dynamic regardless of content volume |

If **any** dynamic signal is present ⇒ the build is dynamic. **Do not ask** — the
requirements already answered Gate D. State the verdict and the signals in one line.

If **no** dynamic signal is present (brochure, menu, article, portfolio, landing
copy — content that changes only at deploy time and is the same for everyone), the
content is genuinely static-leaning ⇒ **ask the user**:

> "Your content is static (it only changes when you edit it), so I can build this
> either way. **Static** is simpler and cheapest to host; **dynamic** uses a React/
> Next.js app — same look, easier to extend later (CMS, search, forms, live data).
> Which do you want? (My recommendation: dynamic, unless you want the simplest
> possible deploy.)"

No interactive harness ⇒ decide from content and disclose: the default is
**static-output** (pre-rendered/SSG) — but see Gate F: "static" is an output mode,
not an excuse for hand-written HTML unless the user explicitly chose it.

**Mixed** requirements (marketing pages + an app section + a live pricing fetch) ⇒
dynamic shell; static-leaning routes get pre-rendered (Next SSG/ISR) so they stay
fast and crawlable.

## Gate F — framework selection

Hard rule: **a framework is the default. Plain HTML/CSS/JS only when the user
explicitly asks for "plain HTML", "no framework", "just HTML/CSS files"** — never
as a silent default. The framework IS the maintainability the user asked for:
components instead of copy-paste, one API layer instead of scattered fetches,
typed data instead of ad-hoc objects.

| Situation | Build | Why |
| --- | --- | --- |
| User names a framework ("Next", "React", "Vue", …) | that framework | user's stack wins |
| Dynamic + SEO-critical public pages (marketing, docs, commerce, blog) | **Next.js (App Router)** | SSR/SSG/ISR, metadata API, server components carry content to crawlers |
| Dynamic + app behind interaction (dashboard, tool, internal admin) | **Vite + React SPA** | lightest real-app setup; no server runtime needed |
| Genuinely static-leaning + user chose "static" | Next.js SSG (or Vite SPA seeded) | upgrade path stays free; still a component codebase |
| Explicit "plain HTML/CSS" | HTML mode (this skill's legacy contract) | the user asked |

Defaults inside framework mode (disclose if you deviate):

- **TypeScript, strict** — always; `any` needs a written justification comment.
- **Routing**: Vite SPA → `react-router` with **HashRouter** by default — the
  deliverable may be opened from `file://` (origin `null`), where BrowserRouter's
  `history.pushState` throws `SecurityError` and blank-screens the app; hash
  routing works identically on dev servers and static hosts. Next → App Router.
  No framework + hand-rolled routing.
- **Server state**: TanStack Query. Zero-dependency constraint (must run without
  installing anything beyond React) → the bundled `useApiQuery` template
  (assets/react/use-api-query.ts) — same contract, less convenience.
- **Client state**: none until proven needed; `zustand` when it is. Never Redux for
  a greenfield deliverable.
- **Styling**: the skill's token system in plain CSS (`styles/tokens.css`) + CSS
  modules or utility classes. Tailwind only if the user's codebase already uses it.
- **Forms**: native + small helpers; a form lib only for genuinely complex forms.

## Gate A — animation level

Motion is a cost (bundle, main-thread, accessibility, taste). Classify before
designing any animation:

| Level | Signals | What it allows |
| --- | --- | --- |
| **L0 functional** | dashboards, monitoring, data tools, forms — the user works here daily | transitions ≤200ms, skeleton→content swap, hover/focus states. No decorative motion. |
| **L1 essential (default)** | consumer apps, landing pages with data, portfolios | L0 + one-shot load reveal, count-ups, hover lift, chart draw-in, subtle page transitions |
| **L2 expressive** | brand/launch pages, product showcases, "make it wow", hero storytelling | L1 + hero motion, scroll-driven scenes, parallax, animated sequences |

**3D signals**: a physical product (device, furniture, real estate, vehicles),
spatial/geographic data, an immersive landing, or the user says "3D", "WebGL",
"interactive model", "game-like". 3D for abstract dashboards is decoration — deny it.

**The gate question** — if the level is L2 *or* any 3D signal is present, ask:

> "This design warrants expressive motion. Do you want **2D** (CSS/Framer Motion —
> fast, light, works everywhere), **3D** (WebGL via react-three-fiber — heavier,
> needs a capable device), or **hybrid** (one 3D hero moment + 2D everywhere else)?
> (My recommendation: hybrid — the wow of 3D where it counts, the speed of 2D
> everywhere else.)"

No harness ⇒ decide and disclose: strong 3D signal ⇒ **hybrid** (one lazy-loaded 3D
scene, poster fallback); otherwise **2D**. Pure 3D only when the user explicitly
chose it.

Library picks by decision (never add a library for what CSS already does):

- L0/L1: CSS transitions/keyframes + the skill's rAF helpers (`countUp`, chart
  draw-in). Zero new dependencies.
- L2 2D: **Framer Motion** (layout, presence, stagger); **GSAP + ScrollTrigger**
  only for genuinely scroll-timed sequences (dynamic-import it — it's heavy).
- 3D: **@react-three/fiber + drei**, lazy-loaded per the budget in
  `animation-system.md` §5.

Every level below L2 must not add a motion library at all. L2 with 3D must not add
two — `@react-three/fiber` replaces Framer Motion for the 3D scene; 2D stays CSS.

## Defaults when the user cannot answer (disclose all of them)

| Decision | Default |
| --- | --- |
| Gate D, no dynamic signals, no reply | static-output build (SSG/seeded SPA) + disclosure |
| Gate D, dynamic signals present | dynamic, no question asked |
| Gate F, app-type product | Vite + React SPA |
| Gate F, public content + app mix | Next.js App Router |
| Gate A ≤ L1 | CSS + rAF helpers, no motion library |
| Gate A, L2/3D signal, no reply | hybrid when the 3D signal is strong; else 2D |
| Tone | content decides: data/monitoring → dark command-center; brand/content → clean light; kids/lifestyle → warm-playful; finance/legal → corporate-strict |
| Shell | 4+ views or multi-metric monitoring → sidebar rail; single-focus pages → top-nav canvas |
| Density | dashboards → data-rich; marketing → airy |
| SEO scope | public pages → full pass; internal tools → basic |

## Research step (per requirement, Phase 2)

For unfamiliar domains research (and cite) before designing: how leading products in
the field structure the UI (module shapes, not colors), what data the domain expects
(units, thresholds, authorities), which real APIs can feed it (prefer free, no-key,
CORS-open APIs for deliverables that must run anywhere), and the SEO pattern for the
page type. For the chosen animation level, research current library versions and
bundle costs before adding anything. Record findings in notes.md — they are the
brief the design is measured against.
