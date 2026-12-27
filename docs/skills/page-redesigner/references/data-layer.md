# Data layer — real data, honest fallback, smoke-tested

Two modes, same doctrine: the frontend renders from **one typed API layer**, and
when the API is unreachable the deliverable still works — from an **embedded seed
that is honestly labeled**, never from blank panels pretending data is coming.

## 1. Framework mode (the default)

- Base URL from env only (`VITE_API_BASE_URL` / `NEXT_PUBLIC_API_BASE_URL`); empty
  ⇒ same-origin `/api` (dev proxy: `vite.config` `server.proxy` / Next `rewrites()`).
  See `react-architecture.md` §2 for the client/endpoints/types contract and the
  grep enforcement.
- Server state in TanStack Query (or the zero-dep `useApiQuery` template) with
  per-type `staleTime`; mutations invalidate or optimistic-update deliberately;
  polling lives in the hook and pauses on hidden tabs.
- **CORS**: prefer the same-origin proxy over asking the API to allow your origin.
  For public no-key APIs (open data, weather, geocoding) direct fetch with
  `Access-Control-Allow-Origin: *` is fine — verify it with one curl before
  designing around it.
- **Seed fallback (when the deliverable must demo without its backend)**: embed the
  same dataset (`src/data/seed.json`) and route every fetcher through one
  `withSeedFallback(fetcher, seedKey)` helper:

  ```ts
  export async function fetchAirQuality(city: City): Promise<AirSnapshot> {
    try {
      return await request<AirSnapshot>(endpoints.airQuality(city.lat, city.lon, params));
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw e; // real API error → real error state
      return seedFor(city);          // network/server down → labeled sample data
    }
  }
  ```

  Rules: the fallback dataset is real-shaped and marked **"sample data — API
  unavailable"** in the UI (a status chip, not a disclaimer nobody reads); client
  4xx errors are NOT swallowed (a bad query is a bug to surface, not to paper
  over); the README lists which surfaces degrade to seed.
- **Auth** (when the app has it): tokens in httpOnly cookies where the backend
  allows; refresh handled in the client layer (single retry after refresh);
  never commit credentials, never hardcode tokens, never put secrets in
  `localStorage` because it was convenient.

## 2. HTML mode (legacy contract — plain HTML deliverables)

- **Mode A — content page** (landing/marketing): all meaning-bearing copy stays in
  the HTML (crawlers and no-JS users see it). The API drives dynamic features: lead
  capture (`POST /api/leads`), live stats, availability, FAQ hydration. Static
  first-render, upgraded interactivity when the server runs.
- **Mode B — data-driven app** (dashboard/tool): lists render from data via JS.
  Embed the same dataset in the page (`<script type="application/json"
  id="seed-data">…`) so the page renders fully from `file://` or when the API is
  down, and re-renders from `/api` when available. One dataset, two sources,
  identical — never fake "live" data.
- Copy `assets/server_template.py` → `server.py`; `assets/seed_template.json` →
  `data/seed.json`; replace sample rows with the project's real entities. Run:
  `python server.py --static . --seed data/seed.json --port 8787`. Stdlib only;
  serves statics + `/api/health`, `GET/POST /api/<entity>`.
- Every fetch wrapped with the try/fallback pattern (see `live-data-layer.md`
  history in git if needed); every mutating UI shows the honest result and works
  read-only without the server.

## 3. API smoke test (both modes, before delivery)

1. Start the server (framework: `npm run build && npm run preview`, or the real
   backend if one ships; HTML: `python server.py …`).
2. `curl -s localhost:PORT/api/health` (HTML mode) or one representative GET →
   200 + the expected shape; record output in notes.md.
3. One GET per entity/surface used by the UI → 200, field names match
   `lib/api/types.ts` (a mismatch here is the #1 blank-page cause).
4. One POST round-trip when mutations exist → created row appears in a fresh GET;
   test rows cleaned up.
5. **Fallback path test**: stop the backend, reload the page → surfaces render the
   labeled seed (or the designed error state with Retry) — never a blank panel,
   never an unhandled promise rejection in the console.
6. Probe BOTH modes when applicable: the seeded/offline render and the live-API
   render must both pass the layout probe.

## 4. The fallback rule is absolute

The user's first click may be a static preview, a sandboxed demo, or a flaky
network. A page that renders empty rows "until you run the backend" is a broken
page with extra steps. Embedded seed = the demo never lies; the live API = the
upgrade. And the reverse: seed data is always visibly marked sample — a screenshot
of sample data presented as real data is worse than an error state.

No secret ever goes into seed files, client code, or the repo (integrity rule 11).
