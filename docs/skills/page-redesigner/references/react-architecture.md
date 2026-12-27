# React architecture — modular, maintainable, single-point API

The deliverable is a codebase the user keeps building on. Every rule here exists to
prevent the two ways generated frontends rot: copy-pasted components, and endpoints
scattered across files. Copy the ready-made templates from `assets/react/` — they
implement this contract verbatim; customize entity names, not the contract.

## 1. Structure (feature-sliced)

Vite + React SPA:

```
src/
  main.tsx, App.tsx            # providers + router only
  routes/                      # one lazy page per route: const X = lazy(() => import('./X'))
    DashboardPage.tsx
    ForecastPage.tsx
  features/<domain>/           # ONE folder per product domain
    api.ts                     # this domain's fetchers (built on lib/api)
    hooks.ts                   # useAirQuality(), useCitySearch(), ...
    components/                # domain components (StatCard, ForecastChart, ...)
  components/ui/               # the design-system kit: Button, Card, Skeleton, ...
  components/layout/           # AppShell, Topbar, Rail — the page furniture
  lib/
    api/
      client.ts                # THE fetch wrapper (single-point, env-driven)
      endpoints.ts             # EVERY endpoint path in one file
      types.ts                 # shared API types
    format.ts                  # number/date/unit formatting helpers
    constants.ts               # app-level constants (cities, categories, ...)
  data/seed.json               # embedded fallback dataset (when the API may be absent)
  styles/
    tokens.css                 # design tokens — the only place colors/spacings live
    base.css                   # reset, typography, focus, scrollbars
```

Next.js (App Router): same skeleton, with `app/` routes instead of `src/routes/`,
server components fetching directly, `'use client'` only on interactive leaves, and
`components/ui` + `lib/` shared at the repo root. Never duplicate the API layer per
route.

## 2. The single-point API layer (non-negotiable)

Three small files own *everything* about how the app talks to the network:

**`lib/api/client.ts`** — the one place that knows the base URL, headers, errors:

- Base URL from env: `import.meta.env.VITE_API_BASE_URL` (Vite) or
  `process.env.NEXT_PUBLIC_API_BASE_URL` (Next). Empty ⇒ same-origin `/api` (proxy in
  dev: `server.proxy` / `rewrites()`).
- One `request<T>(path, opts)` used by every fetcher: JSON in/out, timeout via
  `AbortController` (default 15s), `ApiError { status, code, message }` normalization,
  one retry for idempotent GETs on network/5xx, optional auth-header injection.
- Nothing else in the codebase may call `fetch`/`axios` directly.

**`lib/api/endpoints.ts`** — every path as a typed builder:

```ts
export const endpoints = {
  airQuality: (lat: number, lon: number, params: AirParams) =>
    `/v1/air-quality?latitude=${lat}&longitude=${lon}&${new URLSearchParams(...)}`,
  cityGeo: (name: string) => `/v1/search?name=${encodeURIComponent(name)}&count=5`,
};
```

Adding/renaming an endpoint is a one-file change; views break at compile time, not in
production.

**`lib/api/types.ts`** — response/request types shared by client, hooks and mocks.

**Enforcement** (grep before every delivery — a hit outside lib/api is a bug):

```bash
grep -rn "fetch(" src --include="*.ts*" | grep -v "lib/api"        # must be empty
grep -rn "localhost:\|http://\|https://" src --include="*.ts*" \
  | grep -v "lib/api" | grep -v "// "                              # must be empty
```

**`.env.example`** ships with every var documented; `.env` never enters the repo or
the zip. No secret ever goes into a deliverable (integrity rule 11).

## 3. Data flow — components never fetch

`components → feature hooks → lib/api`. Feature hooks are the only callers of the
API layer and the only place fetch/cache policy lives:

```ts
// features/air/hooks.ts — with TanStack Query
export function useAirQuality(city: City) {
  return useQuery({
    queryKey: ['air', city.id],
    queryFn: () => fetchAirQuality(city),
    staleTime: 5 * 60 * 1000,   // air data changes slowly — don't refetch per render
    retry: 1,
  });
}
```

Zero-dep constraint ⇒ the bundled `useApiQuery(fetcher, key)` template: same
loading/error/data/refetch contract, AbortController cleanup on unmount, stale
window, manual refetch. Whatever the engine, **components consume
`{ data, isPending, error, refetch }`** and render states — nothing else.

- Mutations: wrap `request()` calls in feature-level mutators; update cache
  deliberately (invalidate or optimistic + rollback); UI always shows the honest
  result (created / failed + why).
- Polling: interval in the hook (query `refetchInterval` / hook timer), never
  `setTimeout` chains in components. Pause when the tab is hidden.

## 4. Every async surface has four states

Skeleton → content → error → empty. Any panel that can fail to load must implement
all four; "loading" spinners are not a substitute for skeletons, and blank space is
not a state:

- **Skeleton** mirrors the final layout (same box shapes/heights) so nothing shifts
  when data lands; shimmer is CSS, cheap.
- **Error** names what failed and offers `Retry` (wired to `refetch`); the rest of
  the page keeps working.
- **Empty** (zero rows / no results) says so and offers the next action ("Add a
  city", "Clear filters").
- Async surfaces render nothing `undefined`-ish: no `data &&` chains that silently
  blank the page — the state machine decides, `components/ui/states.tsx` provides
  the parts.

## 5. Component contracts

- One component per file, named exports, typed props (no `any`); ≤ ~200 lines per
  component file, else split by responsibility.
- Presentational vs connected: domain components take data via props; only route
  pages and feature hooks touch data. This keeps components testable and portable.
- Shared primitives live in `components/ui` only after a second consumer appears;
  premature abstraction is as bad as duplication.
- Lists need stable `key`s from data (not array index); interactive lists get
  keyboard focus support.
- No `useEffect` for deriving render values; no fetch in render paths; effects clean
  up (abort, disconnect observers, clear timers).
- Accessibility floor (`design-system.md` §6) applies to every component:
  focus-visible, labels, roles, contrast.

## 6. Quality gates (before any delivery claim)

```
npx tsc --noEmit          # type errors = build fails
npm run lint              # zero errors (warnings listed in notes)
npm run build             # production build exit 0
```

`scripts/build_gate.py` orchestrates this, parses output, prints bundle sizes.
Console must be clean on load (probe enforces); no leftover `console.log`,
debugger flags, commented-out code blocks, or TODO placeholders in the final diff.

## 7. Working inside an existing codebase

When the user's repo already has a stack, the skill defers to it: their router,
their state lib, their styling system. Add the single-point API layer only if the
repo lacks one (or conform to theirs — e.g. an existing `services/` folder). Never
introduce a second styling system or a competing state library. New components
match the repo's naming, folder and export conventions — read before writing.
