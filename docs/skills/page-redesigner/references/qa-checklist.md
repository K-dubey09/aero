# QA gate — self-verification protocol

Run the gates after building, and again after *any* change (integrity rule 10).
Exit codes: `0` = pass, `1` = failures found. Fix the source, re-run, repeat until
green — then do the visual review. Never describe a check as passed if you didn't see
its output.

## 0. Build gate — framework mode, run FIRST

```bash
python scripts/build_gate.py <project-root>     # detects vite/next, runs typecheck + lint + build
```

Or manually: `npx tsc --noEmit && npm run lint && npm run build`. Zero type errors,
zero lint errors, build exit 0 — then note the printed chunk sizes against the
budgets in performance.md §1 (initial route, heavy lazy chunks). A deliverable that
doesn't compile is not a deliverable. This gate runs before the probe — there is
nothing to probe otherwise.

Serve the production build for probing: `npm run preview` (Vite, :4173) or
`next start` (:3000) — **probe the built app, not the dev server** (dev-only
overlays hide real issues).

## 1. Static checks — `scripts/qa_check.py` (HTML mode)

```bash
python scripts/qa_check.py <pages-folder>          # human-readable report
python scripts/qa_check.py <pages-folder> --json   # machine-readable
```

Catches, with file:line evidence:

- **Unbalanced HTML tags** (the classic unclosed `<div>` that eats the footer)
- **Duplicate `id` attributes** (invalid HTML; silently breaks `getElementById` wiring)
- **Missing `<meta name="viewport">`**, missing `<html lang>`
- **Placeholder leftovers**: TODO, FIXME, XXX, lorem, `undefined`, `NaN`, `【…】`, `待补充`
- **Broken relative assets**: every `src`/`href`/CSS `url()` must exist on disk
- **Internal page links** resolving to real files
- **CSS brace balance** per stylesheet
- **JS syntax** via `node --check` when Node exists (skipped with a note otherwise)
- **Overflow-risk patterns**: fixed pixel widths > 900 on containers, tables with no
  scroll-container hint, `<img>` without `alt`
- **Thin-content warning**: pages with < 400 chars of visible text (likely an empty
  area problem — rule 4), headings immediately followed by headings (orphan headers)

**Layout-failure rules (each one maps a failure the browser probe measures, verified
against browser ground truth — so a static run predicts the same verdict):**

- **F1 — uncontained fixed-width table**: any CSS rule putting `width: >=500px` on a
  table-ish selector when no table sits inside an `overflow-x` scroll container →
  horizontal page scroll on small screens. Fix: wrap in `overflow-x:auto`, use
  `width:100%` + `min-width`.
- **F2a — skinny canvas**: a canvas container (`body`, `main`, `.grid`, `.container`…)
  capped at `max-width <= 720px` with no `min-width >= 900px` media query anywhere →
  phone column with dead gutters on desktop. Fix: add a >=1024px desktop shell.
- **F2b — left-hugging canvas**: canvas capped at 721–1200px, not centered, no desktop
  breakpoint → dead right gutter on wide monitors. Fix: center it or fill the viewport.
- **F3 — rail that can't fit short laptops**: a rail/sidebar pinned to viewport height
  (`100vh` / `top:0;bottom:0` / `inset:0`) packing >=4 top-level modules, whose
  `max-height` degradation ladder stops above 768px (and no `data-probe-allow-scroll`
  marker) → rail content cut off on 900/768px-tall viewports. Fix: extend the ladder
  with tiers at >=768px hiding further modules until it fits, or mark the rail.
- **F4 — scroll-gated reveal**: CSS hides content by default (`opacity:0`) and JS
  reveals it via `IntersectionObserver` + a class — content is invisible in full-page
  screenshots, print and crawlers (a `prefers-reduced-motion` un-hide does NOT fix it;
  this exact defect blanked whole sections in a benchmark build while both gates
  passed). Fix: one-shot load animation (CSS `animation … forwards`) or no hidden
  state. Deliberate click-toggled widgets may be marked `data-qa-allow-reveal`.

Warnings vs errors: warnings (thin content, style soup) don't fail the gate but must be
acknowledged in your notes; errors do fail it.

## 2. Browser probe — `scripts/layout_probe.py`

```bash
python scripts/layout_probe.py <pages-folder>                 # default sweep (files)
python scripts/layout_probe.py http://127.0.0.1:4173 --devices all   # built app URL
python scripts/layout_probe.py page.html --viewports 1440x900,375x812 --shots /tmp/shots
```

Accepts a file/folder target **or an http(s) URL** (built preview server). Drives
the `agent-browser` CLI. Per page × viewport it verifies:

- **No horizontal page scroll** (`scrollWidth > clientWidth` at 375px is the usual catch)
- **No element exits the viewport** (bounding-box sweep, ignoring intentional
  scroll containers; reports tag/class/right-edge for the first offenders)
- **Fixed panels fit**: elements matching `.rail, .sidebar, aside, [data-probe="panel"]`
  whose `scrollHeight > clientHeight` — fails unless the element opts out with
  `data-probe-allow-scroll` (e.g. a genuinely scrollable data list)
- **Console errors** collected from the page load
- **Thin pages** flagged by rendered text length
- **Screen coverage** ≥60% of the first viewport covered by painted surface
  (text leaves, media, controls, non-transparent backgrounds — page background does
  not count). Below the floor = FAIL ("dead screen area"); the rollup prints min/avg
  per page. Escape hatch: `data-probe-ignore-coverage` on `<body>`, only with a
  README justification. See layout-patterns §8 for how to design to it.
- Optional `--shots DIR` saves screenshots (review these visually — see §3)

If `agent-browser` is not installed, the script exits `3` (SKIPPED) and prints install
instructions. In a browser-less environment you must then do the manual fallback (§4)
and say plainly in your reply that the automated probe could not run.

## 3. Visual review (after the gate is green)

Screenshots are evidence, not decoration. At minimum review: desktop 1440×900 for each
page (or the 2–3 most complex), one small-laptop 1366×768, one phone 375×812. **Always
include at least one FULL-PAGE screenshot** (`agent-browser screenshot --full out.png`
after `set viewport`) — per-viewport shots hide below-fold defects such as scroll-gated
reveals leaving whole sections permanently blank. Look for
what scripts can't see: duplicated sections, misaligned columns, broken numbering,
washed-out contrast, charts rendering as empty boxes, text clipped mid-word, a cover
or hero that repeats itself. Read screenshots at reduced size; never open full-size
figures (image budget discipline). Every visual defect loops back to §1/§2 and the
gate re-runs.

## 4. Manual fallback (no headless browser)

State the limitation, then verify by other means and say which: (a) static gate
green, (b) recompute panel pixel budgets from the CSS by hand (sum paddings, line
heights, row counts) with the arithmetic shown, (c) confirm every `min-width` sits
inside an `overflow: auto` container by grepping, (d) explicit note in the final reply:
"verified statically + by arithmetic; browser probe not run here".

## 5. Data consistency pass

For each key number (the hero stat, totals, dates): grep the folder, confirm every
occurrence either matches the canonical dataset or is deliberately different with
visible copy explaining why. List the verified numbers in your notes, not just in your
head. Cross-page contradictions found by the user after delivery are the most
embarrassing class of bug — and the cheapest to prevent.

## 6. Definition of done

**Framework mode:** build gate exit 0 (typecheck + lint + build, chunk sizes within
budget); probe exit 0 against the served production build (device matrix on primary
routes); console clean; skeletons→content swap verified (no shift failures, no blank
states); seed-fallback path exercised (stop the API, surfaces show labeled sample or
ErrorState with Retry — data-layer.md §3); states grep: no `fetch(` outside lib/api;
README (run/env/deploy) written; screenshots reviewed at ≥3 sizes incl. one
full-page; suggestions drafted.

**HTML mode:**

- [ ] `qa_check.py` exit 0 (warnings acknowledged in notes)
- [ ] `seo_check.py` exit 0 (SEO/performance gate — see Gate S below)
- [ ] `layout_probe.py` exit 0 (or manual fallback §4 completed and disclosed)
- [ ] Screen coverage ≥60% on primary pages at 1920×1080 (rollup line) — the design
      owns the screen, not a column in the middle of it
- [ ] Device matrix run on primary pages (`--devices all`) — phones, tablets,
      laptops, desktops; per-class rollup all "ok"
- [ ] Screenshots reviewed at ≥3 viewport sizes; defects fixed and gate re-run
      (at least one FULL-PAGE screenshot — see §3)
- [ ] Content inventory: every source section located in the new design
- [ ] Data consistency pass done
- [ ] README written (file map, what changed, sample-data caveats)
- [ ] Suggestions list drafted (3–5 ranked next improvements)
- [ ] If server.py ships: API smoke test passed in BOTH probe modes (below)

## Gate S — SEO/performance: `scripts/seo_check.py`

```bash
python scripts/seo_check.py <pages-folder>         # exit 0 = pass
```

Enforces `references/seo-and-performance.md`: unique titles/meta descriptions,
viewport + canonical + OG/Twitter, `lang`, one `<h1>`, valid JSON-LD (with the
Aug-2023 FAQ rich-result reality), image width/height (CLS), no render-blocking
head scripts, `font-display`, and — when a canonical URL is declared — robots.txt +
sitemap.xml that actually list every page. Fix at the source and re-run until exit 0;
a placeholder canonical must be listed in the README.

## Device-matrix probe

```bash
python scripts/layout_probe.py <pages-folder> --devices all        # 16 viewports
python scripts/layout_probe.py <pages-folder> --devices phone,tablet
```

Classes (Statcounter-informed, CSS px): phone 360×800 / 375×667 / 390×844 / 412×915 /
430×932 / 844×390-landscape; tablet 768×1024 / 820×1180 / 1024×768 / 1024×1366;
laptop 1280×720 / 1366×768 / 1440×900 / 1536×864; desktop 1920×1080 / 2560×1440.
The summary prints a per-class rollup. Run `--devices all` on the primary pages at
least once per delivery; the default 4-viewport sweep is the per-edit quick check.

## Live-data smoke test (when server.py ships)

1. `python server.py --static . --seed data/seed.json --port 8787 &`
2. `curl -s localhost:8787/api/health` → `{"ok": true, "tables": {...}}`
3. `curl -s localhost:8787/api/<entity>` → JSON array, one row per seed entry
4. `curl -s -X POST -d '{"name":"test"}' localhost:8787/api/<entity>` → 201, then the
   row appears in a fresh GET (persistence proven; test rows cleaned after).
5. Probe BOTH modes: the `file://` page (seed fallback) and `http://127.0.0.1:8787`
   (live). Record all outputs in notes.md.
