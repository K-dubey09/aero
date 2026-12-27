# Animation system — levels, libraries, reduced-motion, 3D budget

Motion follows the Gate A decision (`dynamic-first.md` §4). This file is the
implementation contract for whatever level was chosen. The meta-rule: **animation
must never cost content, clarity, or frames** — no jank, no hidden-until-scrolled
text, no 2-second intros before the product appears.

## 1. Universal rules (every level)

- **Animate only `transform` and `opacity`.** Animating width/height/top/margin
  forces layout on every frame; if a size must change, animate `transform: scale`
  or a pre-measured `max-height`/CSS Grid `grid-template-rows: 0fr→1fr` transition.
- **One-shot load animations, never scroll-gated reveals.** Content hidden by
  default (`opacity: 0`) and revealed by `IntersectionObserver`/`whileInView` is
  invisible in full-page screenshots, print, and crawlers — integrity rule 8, and a
  real benchmark failure. Reveal patterns: CSS `animation: rise .45s ease-out
  forwards` on load, or motion that starts visible. If something must wait for
  viewport entry (a heavy chart), the *container* is what lazy-mounts — the content
  itself is never opacity-hidden by default.
- **`prefers-reduced-motion: reduce` is honored everywhere** — one global guard:

  ```css
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; scroll-behavior: auto !important; }
  }
  ```

  Framer Motion: `useReducedMotion()` to skip variants. 3D: render one static frame.
- **Durations/easing tokens**: fast 120ms (hover), base 200ms (state change), slow
  400ms (enter/exit); `ease-out` for entries, `ease-in-out` for moves. Nothing
  ui-blocking exceeds 600ms.
- **Never animate**: price/data text (except count-up with reduced-motion opt-out),
  form inputs while typing, anything the user is reading, the page's LCP element.
- **Motion communicates state**, not personality-for-its-own-sake: skeleton→content
  swap, hover affordance, destructive-action confirm, tab/route continuity.

## 2. Level implementations

**L0 functional** — transitions only: hover/focus, skeleton→content crossfade
(150–200ms), table row hover, dialog open/close (scale+fade 150ms). No entrance
choreography. Zero JS animation code.

**L1 essential** — L0 plus:
- One-shot staggered entry on the dashboard/hero (children `animation-delay` in
  CSS, ≤400ms total, `forwards`).
- `countUp(el, target)` rAF helper for hero numbers (design-system §5) — numbers
  render as final text for no-JS/crawlers; animation is enhancement.
- Chart draw-in: area path `stroke-dashoffset` / opacity 300–600ms, once.
- Hover lift on cards: `translateY(-2px)` + border shift, ≤120ms.
Implementation: CSS keyframes + the two rAF helpers. **No motion library.**

**L2 expressive (2D)** — Framer Motion (motion/react) for: page transitions
(fade+8px slide, 250ms), shared-layout transitions between list→detail, presence
dialogs, staggered lists. GSAP + ScrollTrigger (dynamic-imported) only when the
design genuinely needs scroll-timed sequences (hero storytelling). Keep the L1
rules for everything data-bearing.

## 3. 3D scenes — the budget

3D is a loaded asset with a render loop; it must earn its bundle bytes:

- **Lazy-load the scene**: `React.lazy(() => import('./Scene3D'))` wrapped in
  Suspense; while loading show the **poster** (a static render/image with the same
  aspect ratio) — never a blank box, never a layout shift.
- **`frameloop="demand"`** (render on state change/orbit) unless true continuous
  animation is the point; pause the loop when the canvas is offscreen or the tab
  hidden (`useVisibility`/IntersectionObserver).
- **DPR clamp**: `<Canvas dpr={[1, Math.min(devicePixelRatio, 2)]}>`; on phones
  cap at 1.5 and reduce effects (no shadows, fewer segments).
- **Asset budget**: scene + textures ≤ ~1.5 MB gzip total; compress textures
  (KTX2/basis), geometry (Draco/meshopt), merge draw calls (`<Instances>` for
  repeats). No 4K textures, ever.
- **Fallback**: WebGL missing/failing ⇒ poster + the same content in 2D (the 3D
  scene is enhancement; the product info is in the DOM).
- **Interaction**: OrbitControls (rotate/zoom) on product models; pointer events
  never hijack page scroll (set `enableZoom` off inside scrollable pages, or zoom
  with a modifier).
- Load the scene **below the fold or after first paint** — the 3D bundle must not
  delay LCP (performance.md §1).

## 4. Hybrid recipe (the default for L2 + 3D signal)

One 3D moment (hero showcase / spatial view), everything else L1 2D:

1. Hero: poster placeholder → lazy Scene3D mounts after mount/idle → controls hint
   chip → reduced-motion users get the poster + content.
2. All scroll sections, cards, tables, dashboards: CSS/L1 rules.
3. Route leaving the hero unmounts the scene (`frameloop` stops, memory frees).

## 5. Verification

- Probe the page with motion ON: no layout shift between skeleton and content,
  coverage still ≥60% (an animated-in section counts only when painted — another
  reason for one-shot reveals), console clean.
- Verify reduced-motion renders **all content** immediately (probe with emulated
  reduced motion or by checking the CSS guard exists and content isn't opacity-0
  by default).
- 3D: verify fallback path (block WebGL in the probe browser if possible), verify
  bundle: the three.js chunk must appear in a separate lazy chunk, not in the
  initial one (`build_gate.py` size printout).
- Scroll performance: no long frames while animating — check via the probe console
  (no `[Intervention]` / jank warnings), and keep total JS parse ≤ budget.
