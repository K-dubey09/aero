# Tone, research, and SEO

## 1. The tone interview (Phase 1)

Ask when the harness lets the user reply; otherwise decide and disclose. The five
questions in SKILL.md map to concrete design decisions:

| Question | If they choose… | Design consequences |
| --- | --- | --- |
| Tone | command-center dark | Dark surfaces, mono numerals, status colors, density up, charts + live modules |
| | clean light | White/soft-gray surfaces, stronger shadows, fewer borders, generous whitespace |
| | warm-playful | Rounded radius up (20–24px), warmer palette, bigger display type, softer microcopy |
| | corporate-strict | Navy/slate palette, restrained accent use, sharper corners (8–10px), table-first |
| Shell | sidebar | Rail module library (layout-patterns §2); content pages still may skip it |
| | no sidebar | Top-nav canvas; invest the rail's energy in a strong page-head + sticky topbar |
| Brand | keep current | Extract existing palette/logo verbatim; build tokens around them |
| | propose | Propose 2 palettes max, show one applied; don't bikeshed |
| Density | data-rich | 12-col masonry, tiles/chips, charts everywhere, compact paddings |
| | airy | Fewer columns, larger cards, slower rhythm — but still no empty areas (rule 4) |
| Fidelity | clean slate | Default. Ignore the old composition; rebuild from research + coverage doctrine (layout-patterns §8); only the content carries over |
| | evolution | Stay close to the current layout; modernize surfaces, fix defects, keep structure |
| SEO | basic / full | See §3; "full" adds OG/Twitter, JSON-LD, perf budget, sitemap notes |

If the user's message already answers some of these (e.g. "dark like a mission
control"), don't re-ask — confirm the rest silently from content and list assumptions.

## 2. Research habits (Phase 2)

Search for, and actually open, at most 3–5 sources per unfamiliar topic:

- Domain structure: "what does a good X dashboard/page include", competitor pages —
  note their module shapes (not their colors/text).
- Data vocabulary: the exact units, thresholds, authorities, and reference values the
  domain uses (e.g. WHO/CPCB ranges for air quality) — these belong on tiles and rails.
- SEO pattern for the page type (§3) and current best practice for meta/OG/JSON-LD.

Cite the URLs you relied on in the delivery notes. Never invent domain facts: real
station names, real plan prices, real regulation numbers — or visibly marked samples.

## 3. On-page SEO checklist

Moved to `references/seo-and-performance.md` — it is now an enforced gate
(`scripts/seo_check.py`) with researched requirements: mandatory canonical, OG/Twitter,
JSON-LD validation (including the Aug-2023 FAQ rich-result restriction), Core Web
Vitals proxies, robots.txt + sitemap.xml. Read it for any SEO request and run the gate
before delivery. The rule that survives here unchanged:

SEO must never fight the content contract: keywords belong in headings the design
already needs; don't add keyword-stuffed hidden blocks.

## 4. Suggested-improvements closing (Phase 8)

Always end the delivery with 3–5 ranked suggestions, each one line + why-now. Good
candidates, chosen to *this* project: port a block into the user's real component
stack; swap sample data for their live API; add the light/dark `prefers-color-scheme`
variant; add the missing page the research revealed competitors have; performance
pass (image formats, font loading); analytics/consent wiring for deploy. Rank by
user value, say in half a sentence why the top one is first.
