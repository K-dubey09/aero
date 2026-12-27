# SEO & performance — researched requirements (verified against current guidance)

Built pages are meant to be *found* and *fast*, not just pretty. Sources this is based
on: Google's Core Web Vitals docs and Aug-2023 structured-data announcement, Statcounter
screen-resolution stats (Nov 2025–Nov 2026), BrowserStack resolution guide (2026).

**Framework-mode mapping**: Next.js covers most of §1 via the Metadata API
(`generateMetadata`/`metadata` export — titles, descriptions, canonical, OG),
`next/image` (dimensions/CLS), `next/font` (font-display), `app/sitemap.ts` and
`app/robots.ts`. Vite SPAs ship the same tags in `index.html` — and since a Vite
SPA's content is client-rendered, public content pages that must be crawled should
be Next.js (Gate F) or pre-rendered; an internal tool behind login doesn't need §3
artifacts at all. Deep performance doctrine lives in `references/performance.md`.

## 1. Every page ships this metadata set

- `<title>` — 15–60 chars, primary keyword front-loaded, brand at the end. One per page.
- `<meta name="description">` — 120–158 chars, a real sentence that earns the click.
- `<meta name="viewport" content="width=device-width, initial-scale=1">` — non-negotiable.
- `<link rel="canonical" href="...">` — one self-referencing absolute URL per page. If no
  real domain exists, use the project's intended domain and LIST it as a placeholder in
  the README (never leave canonical absent — duplicate-content risk is real).
- Open Graph: `og:title`, `og:description`, `og:type`, `og:image` (1200×630). Twitter:
  `twitter:card` = `summary_large_image`. If no image exists, ship `og-image.svg` → note
  that real deployments need a 1200×630 PNG; never fake a URL that 404s.
- `<html lang="…">`; multilingual pages get `hreflang` link alternates (e.g. a Hindi
  card/page: `hi-IN`), and each language version lists the others.
- Favicon: `favicon.svg` (plus `.ico` fallback). Missing = warn.

## 2. Structured data (JSON-LD) — honest usage

Validate at build time: every `<script type="application/ld+json">` block must
`json.loads` cleanly (seo_check.py enforces this). Ship, as applicable:

- `Organization` or `LocalBusiness`/`LegalService`/`MedicalClinic`/`Store`… — name, url,
  logo, sameAs, contactPoint; local businesses add address/geo/openingHours.
- `Service`/`Product` + `Offer` for priced offerings (priceCurrency, price).
- `BreadcrumbList` when pages have a hierarchy.
- `FAQPage` — fine to ship for machine readability, but since Aug 2023 Google shows FAQ
  rich results only for well-known, authoritative government and health websites
  (developers.google.com/search/blog/2023/08/howto-faq-changes; the restriction has been
  reported as effectively retired for everyone). Never promise FAQ rich results.
- Only claim things the page visibly states; match the schema type to the actual business.

## 3. Crawlability artifacts (folder deliverables)

- `sitemap.xml` — every `.html` page, `<lastmod>` = build date, absolute URLs.
- `robots.txt` — `Sitemap:` line pointing at the sitemap.
- All internal links resolve to real files (qa_check enforces).
- One `<h1>` per page; headings never skip a level; every `<img>` has meaningful `alt`.

## 4. Core Web Vitals — targets and the static proxies we enforce

Google's thresholds, assessed at p75 of real visits: **LCP ≤ 2.5 s, INP ≤ 200 ms,
CLS ≤ 0.1**. What that means at build time:

- **LCP**: hero media must not wait on JS. Inline critical CSS; `defer` (or `async`)
  every non-critical `<script>`; no render-blocking external fonts without a system
  fallback. seo_check errors on head scripts without `defer`/`async`.
- **CLS**: every `<img>`/`<canvas>`/`<video>` gets `width` + `height` (or `aspect-ratio`
  CSS); no content injected above the fold after load; web fonts declare
  `font-display: swap`. seo_check warns on missing dimensions / missing `font-display`.
- **INP**: no long synchronous JS on input (split handlers, `requestAnimationFrame` for
  heavy DOM work); count-up/reveal animations must not block the main thread.
- Budget: single page ≤ ~120 KB HTML+inline CSS before assets; no framework by default.

## 5. Content-side SEO

Descriptive anchor text (never "click here"); section anchors for in-page nav; the
primary keyword appears in h1, one h2, title and description naturally — no stuffing.
Real, specific copy beats generic filler: crawlers and buyers both reward specificity.
