# Design system — tokens, components, charts, accessibility

Write the design system CSS before any page. Pages inherit structure; page-specific
files hold only layout tweaks. Everything below is a proven recipe — adapt the palette,
keep the bones.

## 1. Tokens (CSS custom properties)

```css
:root {
  /* surfaces */
  --bg: #0b1210; --bg-2: #0e1613;
  --card: rgba(18, 27, 23, 0.72);
  --line: rgba(255, 255, 255, 0.08);
  --line-2: rgba(255, 255, 255, 0.16);
  /* text */
  --text: #e9f3ee; --muted: #9db3a8; --faint: #6d837a;
  /* brand + status ramps */
  --brand: #2dd4a7; --brand-soft: rgba(45, 212, 167, 0.12);
  --good: #22c55e; --warn: #f59e0b; --bad: #ef4444; --sky: #38bdf8;
  /* shape + type */
  --r: 16px; --r-in: 12px;
  --sans: ui-sans-serif, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif;
  --mono: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
}
```

Light themes: swap surfaces for `#f6f8f7`/white cards, invert `--line` to
`rgba(15, 23, 20, 0.10)`, darken text tokens. Keep status colors' contrast ≥ 4.5:1
against their background in both themes.

Ambient depth without images: two fixed radial gradients + a faint masked grid via
`body::before`/`body::after`. Cheap, and it photographs well in screenshots.

## 2. Type & spacing scale

Body 14px/1.5; page titles 20–34px weight 700–800 letter-spacing −0.01em; card titles
13.5px/600; labels 10–10.5px uppercase letter-spacing 0.10–0.14em color `--faint`;
numerals in `--mono` with `font-feature-settings: "tnum" 1` so columns of numbers align.
Spacing rhythm: 4 / 8 / 12 / 16 / 22 / 34. Card padding 18–20px; inner tiles 12–14px.

## 3. Component recipes

- **Card**: `--card` bg, 1px `--line`, radius `--r`, `backdrop-filter: blur(14px)`,
  `overflow: hidden` (hover glow/tooltips must never widen the page). Head = icon + title
  + optional action slot.
- **Stat box**: uppercase label with icon, big mono value (24–30px), faint hint line.
- **Chip**: icon + tiny uppercase label + mono value; grid of 3–6 for telemetry.
- **Tile** (pollutants/metrics): name+unit row, big value, sub-line with reference
  ("7.4× WHO"), 1px hover border shift. Any tile with a limit/normal range shows it.
- **Badge / pill**: 10.5px/700, colored bg for status; `ghost` variant for neutral tags.
- **Progress bar**: `.bar` track 4–5px, radius 99px, inner `<i>` with width % — used
  everywhere from rails to WHO-limit rows; widths always derive from data.
- **Table**: wrap in `overflow: auto; max-height: Xpx` container; sticky header row with
  solid bg; zebra-free, hover row tint; numeric columns mono + right-aligned; a `.you`
  highlight row style. `min-width` on the table, never on the container.
- **Tooltip**: CSS-only `::after` with `content: attr(data-tip)`, opacity/transform
  transition — good enough for prototypes; no JS lib needed.
- **Switch**: real `<input type="checkbox">` under a styled track — keyboard + a11y free.
- **Skeleton of every page**: skip link → rail/topbar → `main#main` → footer strip
   (freshness note, sources, "sample data" disclosure, links).

## 3b. State components (framework mode — build these FIRST, before any screen)

These live in `components/ui` (copy-ready versions in `assets/react/`); every async
surface composes them instead of improvising:

- **Skeleton**: `<Skeleton w h radius>` primitive + composed skeletons per module
  (`CardSkeleton`, `TableSkeleton rows={6}`, `ChartSkeleton`) — same geometry as
  the content it replaces; shimmer = one CSS keyframe on a gradient overlay,
  disabled under `prefers-reduced-motion`.
- **ErrorState**: icon + what failed (one line, no stack traces) + `Retry` button
  wired to the hook's `refetch`; compact variant for panels, full variant for
  routes.
- **EmptyState**: icon + "nothing here yet" + the next action ("Add your first
  city"). An empty database is a designed screen, not a blank panel.
- **ErrorBoundary**: per-route boundary that renders ErrorState with a "reload
  section" action — a render crash must never white-screen the whole app.
- **StatusChip / DataFreshness**: shows live vs seed vs stale ("sample data — API
  offline") so fallback data is honest (data-layer.md §1).

## 4. Hand-built SVG charts (no libraries)

Why: zero dependencies, runs from `file://`, style matches tokens exactly. This is
the **default** in both modes. In framework mode a chart library (Recharts, visx)
may replace hand-built SVG **only with a written justification** (interactivity the
hand-built path can't reach) — and it must be lazy-loaded and budgeted
(performance.md §1). The recipes below remain the benchmark for what "good" looks
like; a library chart still needs the same axis discipline, tooltips, and
ResizeObserver behavior.

- **Area/line chart**: pad L/R/T/B (~40/14/16/26), y from data max+headroom, gridlines
  every 100 or a round step, dashed threshold lines per category color, `NOW` marker line,
  area gradient fill (0.34 → 0.03 opacity) under a 2.4px line. Hover: overlay dot +
  floating tooltip positioned against `getBoundingClientRect()` of the svg.
- **Bars**: slot width from n, bar = min(34, slot×0.62), past bars at 0.42 opacity,
  peak dot marker; rounded 5px tops.
- **Donut**: `stroke-dasharray` segments on circles, rotate −90°, center label.
- **Gauge**: 260° sweep arc with tick numbers; count-up animation on the number.
- **Day/hour strip**: flex row of colored cells, `data-tip` tooltips, `now` marker.

Render at *actual pixel size* and re-render on resize via one shared `ResizeObserver`
(`el.__rerender = fn` pattern). Crisp axis text beats stretched SVG text.

## 5. Interaction layer

- `countUp(el, target)` with eased `requestAnimationFrame` for hero numbers.
- Keyboard shortcuts `1–5` → views; ignore when typing in inputs.
- Live ticker dot = CSS `breathe` animation, not JS timers.
- JS-off contract: every chart/section must still show its data as text (put the numbers
  in the markup or a `<noscript>`-friendly table; charts enhance, they don't carry).

## 6. Accessibility floor

`:focus-visible` outline on everything; `aria-current="page"` on active nav; `.sr-only`
for icon-only button labels; `skip` link; `lang` on `<html>`; contrast per §1; tables
get `<th scope>`; decorative SVG `aria-hidden`, informative SVG gets `role="img"` +
`aria-label` with the actual numbers.

## 7. Fonts

System stack first (zero network). For CJK content prepend the platform CJK family and
never assume the default sans has CJK glyphs; for charts rendered to SVG text, register
a real font file when the environment lacks CJK system fonts.
