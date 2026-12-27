# Performance — keeping it fast as the app grows

Performance is a design input, not a cleanup step. The doctrine scales with the
product: a two-view tool needs route-splitting and skeletons; a twenty-view app
needs the whole file. "It's getting bigger" triggers this reference in full.

## 1. Budgets (measure at build, not in production apologies)

| Metric | Target | Enforced by |
| --- | --- | --- |
| Initial route JS (gzip) | ≤ ~150 KB framework + app shell | build_gate size printout |
| Per lazy route/chunk | ≤ ~200 KB gzip (charts/3D: justified) | build_gate |
| LCP | ≤ 2.5 s p75 (hero not gated on JS/data) | probe + design review |
| CLS | ≤ 0.1 (skeletons mirror final layout; media has dimensions) | probe |
| INP | ≤ 200 ms (no long sync JS on input; rAF for heavy DOM work) | design rules |
| N+1 fetching | zero (one request per surface per mount, deduped) | hook review |

Adding a dependency = naming what it replaces and its gzip cost in the notes.
`three.js` (~150 KB), a chart lib (~100 KB), an icon pack untrimmed (MBs) each must
pay for themselves in the design.

## 2. Code splitting (routes are the unit)

- **Every route is lazy**: `const Page = lazy(() => import('./DashboardPage'))` in
  the router table (Vite) — Next splits routes automatically.
- **Heavy widgets lazy within a page**: charts, editors, maps, 3D scenes, export
  dialogs — anything >~30 KB or pulling a heavy dep. Wrap in Suspense whose
  fallback is the skeleton of the same shape.
- Initial bundle = shell + first route + ui kit only. Vendor deps the whole app
  shares (react, router, query) land in one vendor chunk; nothing else is global.
- Verify: `build_gate.py` prints chunk sizes; a bar-chart lib in the initial chunk
  of a page without charts is a bug.

## 3. Lazy loading — the three assets

**Images** (the LazyImage template): `loading="lazy" decoding="async"` +
`width`/`height` or `aspect-ratio` (CLS), `srcset`/`sizes` when sources vary,
object-fit crop inside a fixed box. The **hero/LCP image is eager + preloaded**
(`<link rel="preload" as="image">`, `fetchpriority="high"`) — lazy-loading the LCP
image is the classic self-inflicted regression. Next.js: `next/image` does all of
this; opt out only for art direction.

**Components/blocks**: `LazySection` (IntersectionObserver, rootMargin ~200px)
mounts below-fold heavy blocks on approach; the block's space is reserved
(min-height from its skeleton) so mounting doesn't shift the page. Never
opacity-hide content to fake lazy loading (integrity rule 8).

**Data**: fetch on mount, not on import; fetch *per surface* through feature hooks
(dedupe via TanStack Query cache / useApiQuery staleness window); a view switching
cities must not refetch the unchanged parts.

## 4. Skeleton doctrine (speed *perceived* is speed)

- Every async surface renders its **skeleton immediately** (same box geometry as
  content — components/ui/skeleton.tsx), swaps to content with a ≤200ms crossfade.
- Skeleton = the loading state; spinners only for actions (<1s) inside existing
  surfaces, never as a page's data placeholder.
- Skeleton heights must match final content within a few px — a 30px→120px jump is
  both CLS and ugly. Build skeletons from the same components that render content.
- Stale-while-revalidate: returning visitors get cached data instantly, fresh data
  refetches in the background (`staleTime` + TanStack refetch / useApiQuery SWR
  window) — the fastest render is the one you didn't wait for.

## 5. Lists, inputs, and layout

- **Virtualize** any list/table that can exceed ~100 rows (`react-window`/
  `@tanstack/react-virtual`, dynamic-imported) — fixed row height, windowed render.
  Below that: paginate or "load more" — never mount 5,000 nodes because the API
  returned them.
- **Debounce** search/autocomplete inputs ≥300ms; filter/sort inputs can stay
  instant if purely client-side; server-driven filters debounce + abort the stale
  request (AbortController in the client template already does).
- `content-visibility: auto` + `contain-intrinsic-size` on long below-fold sections
  (tables, article bodies) — the browser skips rendering what isn't seen.
- Memoize on evidence: `React.memo` for list-row components, `useMemo` for genuinely
  expensive derivations (aggregations over large arrays), `useCallback` only for
  handlers passed to memoized children. Premature memoization is noise.

## 6. Assets and fonts

- Fonts: system stack first (design-system §7). Web fonts: `next/font` (Next) or
  `font-display: swap` + `preload` + subset (latin only unless content needs more);
  never more than 2 families.
- Icons: import per-icon from a tree-shakeable set (`lucide-react` per-icon) or a
  local SVG sprite; never the barrel of an icon pack.
- Images ship as WebP/AVIF (`next/image` or a build step); SVGs for icons/charts
  are inlined or sprited.
- CSS: one tokens file + per-feature styles; no utility framework unless the repo
  has one. Production build purges dead CSS automatically (Vite/Next both do).

## 7. Network

- API client sends `Accept-Encoding` naturally; payloads: ask the API for only the
  fields the view uses when the API supports it; paginate on the server when
  datasets are big.
- Caching: TanStack Query is the client cache (staleTime per data type: static
  config 1h+, dashboard data 1–5min, search 0); HTTP cache headers on static
  assets (`Cache-Control: immutable` + hashed filenames — the build does this).
- Same-origin `/api` proxy in dev avoids CORS preflights; in prod, same-domain
  routing (nginx/edge) beats CORS headers when you control both ends.

## 8. Verification loop

1. `build_gate.py` — typecheck/lint/build zero + chunk sizes vs §1 budgets.
2. Probe (device matrix) — console clean; skeleton→content swap measured (no
   layout-shift failures); coverage still ≥60%.
3. Data-efficiency pass: count network requests for one user flow (open → filter →
   open detail) — dedupe duplicates via the query cache; list them in notes.md.
4. Slow-path check: throttle thinking — does the skeleton render first, does the
   seed fallback keep the page alive when the API is down (data-layer.md)?
