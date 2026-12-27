# Layout patterns — shells, rails, grids, and filling space

## 1. Choosing the shell

| Signal in the content | Shell | Why |
| --- | --- | --- |
| 4+ distinct views/tabs, or a monitoring workflow with several live metrics | Fixed left sidebar + canvas | The user needs a persistent map of the app; top tabs stretch badly on wide screens and hide context |
| One focus per page: landing, article, menu, order flow | Sidebar-free, top-nav canvas | A rail would sit mostly empty — the emptiest sidebar is worse than no sidebar |
| App views + occasional content pages | Hybrid: sidebar on app pages, top-nav on content pages | Consistent brand bar across both; the rail appears only where it earns its place |
| Existing mobile app with top tabs | Preserve mobile tabs <1024px, add the rail ≥1024px | Mobile was designed deliberately; desktop is the new surface, not a replacement |

Widths that work: rail 228–260px fixed; content canvas reaches ≥92% of viewport width
at ≥1440px (`min(94vw, 1840px)`); `.stage` shifted by the rail width. Surfaces run
wide; *reading measure* does not — prose and long text lines keep a 60–75ch measure via
a nested `max-width: 62–72ch` inside the wide canvas, so wide never means unreadable.

## 2. Sidebar (rail) anatomy — a module library

A rail is a vertical stack of *modules*. Every module must be fed by real content from
the user's domain; an empty or decorative module is worse than a missing one. Pick 3–7
that fit the product:

1. **Brand block** — logo badge + product name + one-line role ("Air Quality Command Center").
2. **Primary nav** — the views, with icons, active state (`aria-current="page"`), and
   optional number-key shortcuts (`1`–`5`) wired in JS.
3. **Live snapshot** — the single most important live fact, always visible: big value,
   category/state label, trend vs. earlier, mini bar, source + timestamp, pulsing LIVE tag.
4. **Watchlist / pinned items** — 3–5 rows: name, mini progress bar, value. Values must
   come from the same dataset as any table elsewhere. Always ends with an "+ Add" affordance.
5. **Active alerts / events** — severity chip (SEV/ADV/INFO) + one-line text + age,
   deep-linking to the page that explains them.
6. **Data feeds / integrations status** — small chips with green/amber dots. Only if the
   product actually has feeds; omit otherwise.
7. **Footer**: primary action button (e.g. "Ask AERO"), tool icon row (refresh, hard
   refresh, theme, share), user/session card with avatar + sign-in affordance.

Topbar (when a rail exists): location/context chip, headline status pill, right side =
clock chip, alert bell with badge, sign-in, primary CTA.

## 3. The 12-column canvas

One grid class per page: `display: grid; grid-template-columns: repeat(12, 1fr)`.
Column spans: hero stat / gauge 4 cols × 2 rows; charts 8–9; side rails of cards 3–4;
full-width bands 12. Between 1024–1279px widen the small columns (span-3 → span-4,
span-4 → span-6) so nothing gets squint-tight. Below 1024px every block goes full-width.

Pair big numbers with their explanation: a gauge alone is decoration; gauge + one-line
"what this means for you" is a product.

## 4. The dead-space ladder (no empty areas, no stuffing)

When a region would sit empty, walk this ladder in order and stop at the first fit:

1. **Real data module** the domain actually needs (telemetry chips, mini table, recent list).
2. **Contextual status** (data freshness, source note, "what this means" line).
3. **Merge** the leftover space into a neighboring block (let the chart grow; two rows).
4. **Narrow the canvas** — 1400px of intentional content beats 1600px with a hole.
5. Never decorative filler: empty illustration boxes, fake quotes, lorem anything.

The inverse error: stuffing. If a row needs 6 modules of thin content to look full, the
page needs fewer, larger modules.

## 5. Graded degradation on short viewports

Fixed panels (rails, right docks) must fit the viewport height — measured, not hoped.
Content budget discipline: tighten paddings by 1–2px across the stack rather than
shrinking one element; then hide auxiliary blocks progressively by *viewport height*,
not width:

```css
@media (max-height: 1000px) { .rail-block.b-feeds  { display: none; } }
@media (max-height:  810px) { .rail-block.b-alerts { display: none; } }
@media (max-height: 740px)  { .rail-block.b-locs   { display: none; } }
```

Rank modules by importance and hide the least important first. The rail may scroll as a
last resort (`overflow-y: auto` + slim scrollbar), but a 900px-tall laptop should see the
footer without scrolling. Keep 3–4px of cushion for cross-platform font metrics — the
probe (`layout_probe.py`) will flag panels whose `scrollHeight` exceeds the viewport.

## 6. Topbar anatomy (no-sidebar pages)

Sticky, 54–58px: context chip (location/section selector) → status pill → spacer →
clock/freshness chip → alerts → sign-in → primary CTA. Below 640px: brand + status +
CTA only; context moves into the page header.

## 7. Mobile contract

Below the breakpoint (usually 1023.98px): single column, blocks in the original mobile
order, desktop-only extras hidden (`.desk-only`), tables scroll inside their container,
tap targets ≥40px, no horizontal page scroll at 375px — this is a probe check, not a
suggestion.

## 8. Screen-coverage doctrine — the design must OWN the screen

A redesign that floats a 1100–1200px column in the middle of a 1920–2560 screen has
thrown away a third or more of the canvas the user paid for. The probe measures it:
a 24×14 sample grid over the first viewport counts points covered by *painted surface*
(elements with their own text, media/controls, or a non-transparent background — the
page background itself does not count). **Below 60% coverage = FAIL** at every device
size. Design to the floor from the first sketch:

- **Wide surfaces**: content containers reach ≥92% of viewport width at ≥1440px
  (`min(94vw, 1840px)`); keep reading measure 60–75ch with nested max-widths (§1).
- **Full-bleed bands**: hero band, stat strip, dark interlude, footer — alternate
  edge-to-edge background bands so the page reads as a composed surface. Bands carry
  content (stats, quotes, media), never blank paint.
- **A composed fold**: the hero occupies ≥85vh as an arrangement — headline block,
  visual/proof block, and a full-width anchor strip (stats, badges, logos) — not one
  centered paragraph with empty thirds.
- **Grids stretch**: a 3-column card row stays 3-wide at 1920 with wider gutters;
  don't collapse to a narrow column when space appears.
- **Fill honestly** (integrity rule 4): coverage is gamed by giant empty colored
  boxes. Every region is filled by real modules per the dead-space ladder (§4).
- **Escape hatch**: `data-probe-ignore-coverage` on `<body>` for deliberately sparse
  pages (coming-soon, minimal cover) — requires a README justification line.

## 9. React-era shell patterns (framework mode)

The same doctrine, expressed in components and modern viewport units:

- **App shell in `dvh`**: `.shell { height: 100dvh; display: grid; grid-template-columns: 240px 1fr; }` with the canvas column `overflow-y: auto` — the rail stays put, content scrolls; on mobile switch to `grid-template-columns: 1fr` + a bottom/hamburger nav. Never `100vh` alone (mobile URL-bar churn); never a page that scrolls the *body* under a fixed rail (probe measures the rail, not the scroll container).
- **Sticky topbar, scrollable canvas**: topbar `position: sticky; top: 0` inside the scrolling column; filters/tables scroll under it. Mobile: topbar collapses to brand + primary CTA (topnav §6 contract).
- **Grid as a component**: the 12-col canvas is one `<Grid>` layout component (CSS grid, named span props: `span={8}`) — pages compose `<Grid><Grid.Item span={4}>…`, so ad-hoc absolute positioning can't creep in.
- **Content-first rendering** (Next): server components carry the meaning-bearing content (crawlers see it); client islands (`'use client'`) add interactivity. A dashboard that fetches everything client-side still ships its chrome + skeleton markup in the server HTML.
- **Skeleton = the layout promise**: route-level Suspense fallbacks render the same Grid/Rail skeleton so the composition exists before data does; coverage is measured against the *rendered* page (skeleton or content — never a blank canvas).
- **Cards are the unit of density** (`components/ui` Card + StatBox/Chip): a 4-tile row + 8-col chart + 4-col rail fills a 1440–1920 canvas with zero dead space; the dead-space ladder (§4) still decides what fills leftovers.
- **Dynamic content height**: data-driven blocks set `min-height` from their skeleton (never a hard `height`), so 3 rows and 30 rows both fit the composition without overflow or emptiness.
