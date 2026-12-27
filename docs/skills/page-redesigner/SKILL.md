---
name: page-redesigner
description: Dynamic-first web UI engineering skill — designs and builds REAL production frontends, not prototypes. Chooses the right build mode per requirement (React/Next.js by default; plain HTML only when explicitly asked), classifies content as static vs dynamic and asks the user to choose only when the content is genuinely static-leaning, classifies animation needs (functional/essential/expressive) and asks 2D vs 3D vs hybrid when motion is a design decision, then builds modular feature-sliced code with a single-point API layer (no hardcoded endpoints), lazy loading, skeleton states, code splitting and performance budgets for growing apps, full-viewport responsive design (no overflow, no dead space), researched SEO and conversion modules. Use when the user asks to build, redesign, modernize, or "make better" any web page, UI, dashboard or app; make a static page dynamic; add real data/back-end behavior; add animations, 2D/3D scenes or motion; fix overflow, empty areas or broken layout; improve performance/lazy loading; generate React/Next.js/TypeScript code; add SEO; or wire up a maintainable frontend architecture. Trigger too on vague phrasings ("make me a website", "make it like this", "make it sell") and rough pasted pages.
---

# Page Redesigner — dynamic-first frontends, engineered and verified

Build or redesign any web UI into a **real frontend** — modular, maintainable, and
measured — not a pile of markup that only looks right in one screenshot. The skill
decides the build mode from the requirements (framework app by default, plain HTML
only when explicitly asked), renders every async surface through designed
loading/error/empty states, keeps every endpoint and env value in one place, and
verifies its own work with a build gate plus a browser probe across a 16-viewport
device matrix before claiming done.

## What this skill produces

One of two build modes, chosen by the decision engine (Phase 1):

- **Framework mode (default)** — a real React + TypeScript application (Vite SPA or
  Next.js App Router), feature-sliced (`features/<domain>/…`), with a single-point
  API layer (`lib/api/{client,endpoints,types}.ts` + `.env`), designed state components
  (skeleton, error, empty), route-level code splitting, lazy-loaded media and heavy
  blocks, and a production build that compiles clean. This is a codebase the user can
  keep building on, not a folder of pages.
- **HTML mode (only when the user explicitly asks for plain HTML/CSS/JS)** — a folder
  of pages + one shared CSS/JS + the optional local REST API (`server.py`, Python
  stdlib + SQLite) from this skill's original contract. All the layout/design/QA
  doctrine still applies; the legacy gates (`qa_check.py`, `seo_check.py`) apply here.

Both modes ship: a README (file map, run commands, env setup, what is sample data),
SEO artifacts when the pages are public, and — always — evidence: gate outputs and
screenshots, not feelings.

## The three golden rules (everything else serves these)

1. **Content continuity.** Inventory every real thing the input has (sections,
   headings, numbers, names, links, disclaimers); the redesign outputs everything
   inventoried — relocated, restyled, never dropped. Invented content is visibly
   marked as sample.
2. **Measure, don't guess.** CSS that "should" fit is not proof. The build is probed
   in a real headless browser (`scripts/layout_probe.py`) across phones, tablets,
   laptops and desktops: no horizontal scroll, no element exiting the viewport, fixed
   panels fitting short laptops, ≥60% first-viewport coverage, clean console. You
   break it, the probe catches it, you fix it — the last probe run must postdate the
   last edit.
3. **Production code, not prototype.** In framework mode the deliverable compiles
   (`tsc` + `eslint` + `build` all exit 0), fetches through one API layer, renders
   through one design system, and degrades honestly (seed fallback when the API is
   unreachable). A `console.log`-strewn single-file bundle, a hardcoded URL outside
   `lib/api`, or a component that renders `null` while "loading" is a defect, not a
   shortcut.

## Workflow

Work the phases in order. Each phase names its reference file — read it before doing
the phase, not after.

### Phase 0 — Triage the input and inventory the content

Figure out which input shape you have, then act accordingly:

- **Existing pages/codebase**: read every page fully. Build a content inventory —
  a markdown table in your working notes: section → what it contains → where it will
  live in the new design (which component, which route). This is your contract.
  In an existing repo, also note the stack (framework, styling, data layer) and work
  *with* it, not against it.
- **Another design** (screenshot, URL, description): extract its *pattern*, not its
  pixels. Rebuild with the user's actual content; never clone text, brands or fake
  numbers from the reference.
- **From scratch**: derive content from the user's description; real facts verbatim,
  inventions labeled sample.
- **A live URL**: fetch, inventory, treat as "another design".

Also decide the responsive contract: preserve the existing mobile experience below
~1024px and add desktop at ≥1024px, unless the user asks for a rebuild of both.

**Fidelity**: default **clean slate** — inventory content, never the old composition;
derive the new structure from research + the coverage doctrine
(`layout-patterns.md` §8). "Evolution" mode only when the user explicitly wants
their layout modernized in place.

### Phase 1 — Decision engine: dynamism, framework, animation

Read `references/dynamic-first.md` and run its three gates. This phase is the skill's
core upgrade — the build mode is a *decision*, not a habit.

- **Gate D — static vs dynamic.** Classify the content: live/user-specific data,
  search/filter/CRUD/auth, feeds or metrics ⇒ **dynamic — build dynamic, don't ask**.
  Brochure/menu/article content that changes only at deploy time ⇒ genuinely
  static-leaning — **ask the user: static or dynamic?** (one question, with your
  recommendation). No interactive harness ⇒ decide from content, state the choice and
  why in one line.
- **Gate F — framework.** React + TypeScript always; Next.js (App Router) when SEO-
  critical public pages or server data; Vite SPA for dashboards/tools behind
  interaction. Plain HTML/CSS **only when the user explicitly asks for it** — never
  as a default.
- **Gate A — animation.** Classify the level (L0 functional / L1 essential / L2
  expressive). L0/L1 proceed with CSS + small rAF helpers. If L2 or any 3D signal ⇒
  **ask the user: 2D, 3D, or hybrid?** (one question, with a recommendation). No
  harness ⇒ default hybrid (one lazy-loaded 3D hero + 2D everywhere) when the 3D
  signal is strong, pure 2D otherwise — and say so.

Then ask the remaining tone questions in one short block (only when the user can
reply): tone (dark command-center / clean light / warm-playful / corporate-strict),
shell (sidebar vs top-nav canvas), brand (keep vs propose), density (data-rich vs
airy), SEO scope (basic vs full). Never re-ask what the user's message already
answers. Every default chosen in silence gets listed in the final reply.

### Phase 2 — Research what you don't know

Search the web when the domain is unfamiliar: how competitors structure this kind of
product, what data/modules the domain expects, which real data sources/APIs exist
(free, no-key, CORS-open APIs are ideal for deliverables that must run anywhere),
which SEO pattern fits the page type. Cite what you relied on. Never invent domain
facts — a weather page needs real station names, a pricing page the user's real
plans. For business pages, run the field-research step in
`references/conversion-and-trust.md` §4.

### Phase 3 — Architecture before code

Read `references/react-architecture.md` (framework mode) or
`references/layout-patterns.md` (HTML mode). Decide and write down, before any
component:

- **Structure**: routes, feature slices (`features/<domain>/{components,hooks,api}`),
  shared UI kit (`components/ui`), layout shell (`components/layout`), design tokens
  (`styles/tokens.css`).
- **Data plan**: which views fetch what, through which hook; server state via
  TanStack Query (or the zero-dep `useApiQuery` template when dependencies must stay
  minimal); mutations; CORS strategy (same-origin proxy preferred); seed fallback
  when the deliverable must demo without its backend.
- **Single-point contract**: every endpoint path in `lib/api/endpoints.ts`, every
  env value in `.env.example`, every color/spacing token in the tokens file. Nothing
  hardcoded anywhere else — grep-enforced at the gate.
- **Code-split map**: which routes/components lazy-load; what stays in the initial
  bundle (react-architecture + performance refs).
- **Section map** (HTML mode or content pages): every inventory row → a named block
  in a named page; dead-space plan per `layout-patterns.md` §4; coverage budget per §8.

### Phase 4 — Design system first, screens second

Read `references/design-system.md`. Write the tokens and primitives before any
screen: `styles/tokens.css` (surfaces, text, brand ramp, radius, type, spacing),
then the shared kit — Button, Card, Chip, StatBox, Badge, Progress, Table, Tooltip,
and the **state components: Skeleton, ErrorState, EmptyState** — plus the layout
shell (Topbar / Rail / canvas). In Next.js this maps to the same tokens + a
component library under `components/ui`. Screens inherit; they never redefine.

### Phase 5 — Build

Framework mode (`react-architecture.md` is the contract):

- Components one per file, named exports, typed props; features colocate their
  components/hooks/api; shared things get promoted to `components/ui` deliberately.
- **Every async surface implements four states** — skeleton (initial, mirroring the
  final layout), content, error (message + retry), empty (next action). No blank
  panels, no endless spinners, no `null` returns.
- Fetching only through feature hooks; hooks only through `lib/api`. TanStack Query
  for server state (staleTime, dedupe, retry) or the zero-dep hook template.
- **Scale discipline** (`performance.md`): route-level `React.lazy` + Suspense;
  images `loading="lazy"` + dimensions (hero image eager + preloaded); virtualize
  lists >~100 rows; debounce search ≥300ms; `content-visibility: auto` on long
  sections; memoize where measured. Skeletons mirror final layout so nothing shifts.
- **Animation** (`animation-system.md`): per the Gate A decision. transform/opacity
  only; one-shot load animations (never scroll-gated reveals — integrity rule 8);
  `prefers-reduced-motion` honored everywhere; 3D lazy-loaded with poster fallback
  and `frameloop="demand"`.
- Charts: hand-built SVG (zero-dep) or a justified, lazy-loaded chart lib; sized by
  container, re-rendered on resize.
- Conversion modules (`conversion-and-trust.md`), SEO artifacts
  (`seo-and-performance.md`) when public.
- Rebuild-from-source rule: fix the component source, re-build; never patch `dist/`
  or append to generated output.

HTML mode: the original contract — one shared `assets/styles.css` + `assets/app.js`,
hand-built inline SVG charts, no CDN, runs from `file://`, data layer per
`references/data-layer.md` (server.py + embedded seed).

### Phase 6 — Structural integrity engineering

Read `references/integrity-rules.md` and apply while building, not after: overflow
containment at the container, panel pixel budgets, graded degradation on short
viewports, fill-don't-stuff, table scroll containers, charts sized via
`ResizeObserver`, app shells sized in `dvh` with scrollable canvases, and dynamic
content measured after render (skeleton ≠ final height mismatch is a layout bug).

### Phase 7 — The QA gate (mandatory, before any delivery claim)

Framework mode:

```
python scripts/build_gate.py <project-root>        # tsc + eslint + build, prints bundle sizes
npm run preview  (or next start)                   # serve the production build
python scripts/layout_probe.py http://127.0.0.1:4173 --devices all   # 16-viewport matrix
```

HTML mode:

```
python scripts/qa_check.py <pages-folder>          # static integrity
python scripts/seo_check.py <pages-folder>         # SEO/performance gate
python scripts/layout_probe.py <pages-folder> --devices all
```

Read `references/qa-checklist.md` for coverage, fixes, and the manual fallback when
no headless browser exists. All gates must exit 0 on the *final* build; API smoke
tests when a server ships; data-consistency grep for every key number. Then
screenshot-review the key pages visually — a script passing is not proof the page
looks right (at least one FULL-PAGE screenshot; look for duplicated sections,
clipped text, charts as empty boxes). If a check cannot run here, say so plainly
instead of implying it passed.

### Phase 8 — Deliver, then suggest

Deliver: the project (zip when asked; `node_modules` excluded, README says
`npm install && npm run dev`), the README (file map, run/env/deploy notes, sample-data
caveats, mapping to the user's existing components when they have a codebase), and
the gate evidence. Then **always** close with 3–5 ranked, concrete suggested next
improvements — the user expects the skill to propose the next move.

## Reference map

| File | Read when |
| --- | --- |
| `references/dynamic-first.md` | Phase 1 — the decision engine: Gate D (static/dynamic), Gate F (framework), Gate A (animation level, 2D/3D/hybrid), defaults when the user can't answer |
| `references/react-architecture.md` | Phase 3/5 framework mode — feature-sliced structure, single-point API layer, state contracts, four-state components, quality gates |
| `references/animation-system.md` | Phase 5, any motion/3D request — levels, library picks, reduced-motion, 3D budget, hybrid recipe |
| `references/performance.md` | Phase 5, any "make it fast / it's getting big" request — budgets, code splitting, lazy loading, skeletons, virtualization, caching |
| `references/data-layer.md` | Phase 3/5/7, any "real data / back-end" request — framework data layer + HTML-mode server.py contract, seed fallback, API smoke tests |
| `references/layout-patterns.md` | Phase 0/3 — shell choice, rail module library, 12-col recipes, dead-space ladder, coverage doctrine, React-era shell patterns |
| `references/design-system.md` | Phase 4 — tokens, type/spacing scales, component + state recipes, hand-built SVG charts, a11y |
| `references/integrity-rules.md` | Phase 6 — the rules that keep pages from overflowing, emptying, or breaking |
| `references/qa-checklist.md` | Phase 7 — running and interpreting the QA gate, build gate, manual fallback, definition of done |
| `references/seo-and-content.md` | Phases 1–2, any SEO request — tone interview, research habits, on-page checklist |
| `references/seo-and-performance.md` | Phase 5–7 — enforced SEO gate: metadata, JSON-LD, CWV proxies, sitemap/robots |
| `references/conversion-and-trust.md` | Phase 2/5, any "make it sell" request — trust ladder, industry modules, CTA hierarchy, field research |

## Assets

| Path | Purpose |
| --- | --- |
| `assets/react/` | Copy-ready framework templates: single-point API client, endpoints, types, zero-dep query hook, Skeleton / LazyImage / ErrorState / EmptyState / ErrorBoundary / LazySection components, `.env.example` |
| `assets/server_template.py`, `assets/seed_template.json` | HTML-mode local REST API (Python stdlib + SQLite) and seed schema |

## Environment notes

- Deliverables go where the user can reach them (downloads/output folder in the
  workspace), zipped with structure intact; `node_modules` never ships in the zip.
  Persist every generator/build script — the user will ask for "one more tweak".
- `scripts/layout_probe.py` accepts both file/folder targets and `http://…` URLs
  (preview servers), and skips itself cleanly when `agent-browser` is missing — then
  you owe the manual fallback results instead.
- Framework builds need network for `npm install` once; the sandbox may be offline —
  check before promising a built artifact, and if `npm install` fails say so plainly
  and deliver the source + README.
- Image budget discipline: review low-resolution screenshots, a handful per task;
  verify charts in the rendered page, never by opening full-size figures.
