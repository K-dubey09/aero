# Integrity rules — why pages break, and the rules that prevent it

Each rule below exists because a real redesign failed without it. Violating one of
these is how "beautiful in the screenshot" becomes "broken on the user's laptop".

## 1. Content continuity (the contract)

Inventory in → inventory out. Every heading, paragraph, number, link, table row,
disclaimer from the source pages appears in the redesign — restyled or relocated, not
deleted. Merge only deliberately, and record the merge. Invented sample content is
labeled as sample. The final README states: "all original sections preserved: list;
changes: list".

## 2. Measure, don't guess

Open the built pages in a headless browser and measure: panel `scrollHeight` vs
viewport height, `document.scrollWidth` vs `clientWidth` at 1440/1280/1024/375,
elements whose bounding box exits the viewport. A 904px rail in a 900px viewport is a
bug even though it "looked fine". Budget pixel heights before building a fixed panel:
add the real heights of brand + nav + modules + footer; if the sum exceeds the
shortest target viewport, cut or degrade *before* writing CSS, then verify by probe.

## 3. Contain every overflow at its container

- Root: `overflow-x: clip` on `html, body` so a stray element can never widen the page.
- Tables and code: wrap in `overflow: auto` containers with `min-width` on the table.
- Charts sized by `ResizeObserver` to the container's `clientWidth`, never a fixed width.
- Cards: `overflow: hidden` so glow/tooltip accents stay inside.
- No fixed pixel widths on layout containers — `max-width` + percentages/flex/grid only.
- Images/canvas/svg: `max-width: 100%; height: auto`.

## 4. No empty areas — and no stuffing

Use the dead-space ladder (layout-patterns.md §4): real data module → contextual
status → merge into neighbor → narrower canvas. Both failure modes count as bugs: a
300px hole beside the hero, and a row of six hollow boxes faking fullness. A sidebar
whose middle is blank is the classic case — fill it with modules fed by the product's
real data (live snapshot, watchlist, alerts, feed status, session card) or drop the rail.
This rule is quantified: the probe measures first-viewport **screen coverage** and
fails below 60% (layout-patterns §8) — filling must come from real content modules and
content-bearing bands, never from blank painted boxes gaming the metric.

## 5. Nothing added that breaks the structure

Every new module must (a) fit the grid vocabulary (named span classes, no ad-hoc
absolute positioning), (b) get measured by the probe after insertion, (c) come with
its degrade behavior (which media query hides it, or how it reflows). If adding a
module breaks the panel budget, the module or the budget changes — not the test.

## 6. One fact, one number, everywhere

The AQI on the dashboard, the rail, and the compare table must agree. Keep a single
dataset (JS object or one canonical page) and derive the rest. When pages must differ
(different station, different day), make the difference explicit in copy, not silent.
Grep the folder for each key number and confirm the sources before delivery.

## 7. Navigation is a graph, not a vibe

Every page links to every other page (rail/nav + in-content links); every link
resolves to a real file; active states match the page (`aria-current`); the hub (if
any) describes each page accurately. The probe checks internal links; you check the
descriptions read true.

## 8. Graceful degradation, by height and by width

Desktop additions hide on phones (`.desk-only`), auxiliary rail blocks hide on short
viewports (max-height ladder), and every interactive enhancement has a JS-off fallback.
"Open on a 1366×768 work laptop" and "open on a 375px phone" are both first-class
test cases, not afterthoughts. Never gate *content* behind scroll-triggered reveals
(`opacity:0` + IntersectionObserver): a full-page screenshot, print, or crawler sees
a blank page — use one-shot load animations instead, and prove it by rendering the
full page, not just the first viewport.

## 9. Fix the source, never the output

Generated output is regenerated from source after every change. Framework mode: fix
the component/hook/token source and re-run the build — never patch `dist/`, never
hand-edit what the compiler produces. HTML mode: hand-editing generated HTML (or
appending patches to it) leaves two sources of truth and guarantees drift; keep
generator scripts persistent and edit them.

## 10. Re-verify after every change

Any change — one CSS value, one component, one dataset row — means re-running the
QA gate (framework: build_gate.py + layout_probe.py; HTML: qa_check.py +
layout_probe.py + seo_check.py when SEO artifacts ship) and a fresh screenshot
review of the affected pages. The last gate run must postdate the
last edit; an unverified edit does not exist. This regression rule is what lets an
agent iterate for hours without rotting the deliverable.

## 11. Live data is real, or declared embedded

A page that shows rows "once you run the backend" is a broken page with extra steps.
Data-driven UIs carry the SAME dataset twice — embedded seed (renders offline,
crawler) and the `/api` endpoint (live upgrade) — with an identical fallback
path on every fetch. Invented selling content (testimonials, credentials, urgency
numbers) is visibly marked sample until the user supplies the real thing, and no
credential ever enters a deliverable.

## 12. States are content

Skeleton, loading, error and empty are *designed screens*, not afterthoughts: every
async surface implements all four (skeleton mirrors final geometry, error offers
Retry, empty offers the next action). Blank panels, `null` returns while loading,
endless spinners, and unhandled-rejection consoles are layout bugs with worse
manners. A page is measured *after* its data arrives — probe the rendered state,
not the shell.

## 13. One config, one source (the no-hardcoding rule)

Every endpoint path lives in the API layer, every env value in `.env.example`,
every color/spacing/radius in the tokens file, every constant in `constants.ts`.
A value duplicated in two components is a future contradiction; a URL hardcoded in
a component is a re-deploy waiting to happen. Enforced by grep at the gate:
`fetch(` outside `lib/api` = fail; `localhost:`/`https://` outside the API layer =
fail; raw hex colors outside tokens = warning to fix.
