#!/usr/bin/env python3
"""seo_check.py — static SEO/performance gate for page-redesigner outputs.

Checks metadata (title/description/viewport/canonical/OG/twitter/lang/favicon),
JSON-LD validity, heading hierarchy, image CLS dimensions, render-blocking scripts,
font-display, and (when a canonical URL is declared) robots.txt + sitemap.xml that
actually list every page.

Usage:  python seo_check.py <pages-folder | page.html> [--json] [--quiet]
Exit 0 = pass (warnings allowed), 1 = errors, 2 = usage error.
"""
from __future__ import annotations

import json
import re
import sys
import xml.etree.ElementTree as ET
from datetime import date
from pathlib import Path

issues: list[dict] = []


def add(level: str, file: Path | str, line: int, msg: str) -> None:
    issues.append({"level": level, "file": str(file), "line": line, "msg": msg})


PLACEHOLDER_RE = re.compile(r"TODO|FIXME|XXX|lorem|待补充|placeholder|example\.com?\b", re.I)


def load_pages(root: Path) -> list[Path]:
    pages = sorted(root.rglob("*.html")) if root.is_dir() else [root]
    if not pages:
        print(f"error: no .html files under {root}")
        sys.exit(2)
    return pages


def head_of(html: str) -> str:
    m = re.search(r"<head\b[^>]*>(.*?)</head>", html, re.S | re.I)
    return m.group(1) if m else html


def check_page(p: Path, seen_titles: dict[str, str]) -> None:
    html = p.read_text(encoding="utf-8", errors="replace")
    head = head_of(html)

    def meta(prop: str) -> str | None:
        m = re.search(rf'<meta[^>]+(?:name|property)=["\']{re.escape(prop)}["\'][^>]*>',
                      head, re.I)
        if not m:
            return None
        c = re.search(r'content=["\']([^"\']*)["\']', m.group(0), re.I)
        return c.group(1).strip() if c else ""

    title_m = re.search(r"<title[^>]*>(.*?)</title>", head, re.S | re.I)
    if not title_m or not title_m.group(1).strip():
        add("error", p, 0, "missing <title>")
    else:
        t = title_m.group(1).strip()
        if len(t) > 65:
            add("warn", p, 0, f"title is {len(t)} chars (>65 truncates in SERPs): {t[:60]}…")
        key = t.lower()
        if key in seen_titles:
            add("warn", p, 0, f"duplicate title with {seen_titles[key]}")
        else:
            seen_titles[key] = p.name

    desc = meta("description")
    if desc is None:
        add("error", p, 0, "missing <meta name='description'>")
    elif not desc or PLACEHOLDER_RE.search(desc):
        add("error", p, 0, "meta description missing or placeholder text")
    elif not 70 <= len(desc) <= 165:
        add("warn", p, 0, f"meta description is {len(desc)} chars (aim 70–165)")

    if not re.search(r'<meta[^>]+name=["\']viewport["\']', head, re.I):
        add("error", p, 0, "missing <meta name='viewport'>")

    can = re.search(r'<link[^>]+rel=["\']canonical["\'][^>]*>', head, re.I)
    canon_url = ""
    if not can:
        add("error", p, 0, "missing <link rel='canonical'> — duplicate-content risk")
    else:
        m = re.search(r'href=["\']([^"\']+)["\']', can.group(0))
        canon_url = m.group(1) if m else ""
        if canon_url.startswith("http://"):
            add("warn", p, 0, "canonical uses http:// — prefer https://")

    for prop in ("og:title", "og:description", "og:image"):
        if meta(prop) is None:
            add("warn", p, 0, f"missing {prop} (social share preview)")
    if meta("twitter:card") is None:
        add("warn", p, 0, "missing twitter:card")

    html_tag = re.search(r"<html[^>]*>", html[:400], re.I)
    if not html_tag or not re.search(r'\blang\s*=\s*["\'][a-zA-Z-]+["\']', html_tag.group(0)):
        add("error", p, 0, "<html> missing lang attribute")

    # headings
    h1s = re.findall(r"<h1\b", html, re.I)
    if len(h1s) != 1:
        add("error", p, 0, f"found {len(h1s)} <h1> elements (exactly 1 required)")
    levels = [int(m) for m in re.findall(r"<h([1-6])\b", html, re.I)]
    for a, b in zip(levels, levels[1:]):
        if b > a + 1:
            add("warn", p, 0, f"heading level skips h{a} → h{b}")

    # structured data
    blocks = re.findall(r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>(.*?)</script>',
                        html, re.S | re.I)
    types: set[str] = set()
    for i, b in enumerate(blocks, 1):
        try:
            data = json.loads(b)
        except Exception as e:
            add("error", p, 0, f"JSON-LD block {i} does not parse: {e}")
            continue
        graph = data.get("@graph", [data]) if isinstance(data, dict) else data
        for node in graph:
            if isinstance(node, dict) and "@type" in node:
                types.add(node["@type"] if isinstance(node["@type"], str)
                          else ",".join(node["@type"]))
    if not blocks:
        add("warn", p, 0, "no JSON-LD structured data (add Organization/Service/BreadcrumbList)")
    else:
        add("info", p, 0, f"JSON-LD types: {', '.join(sorted(types)) or 'none'}")
        if "FAQPage" in types:
            add("info", p, 0, "FAQPage markup: fine for machine readability, but Google has "
                              "shown FAQ rich results only for authoritative gov/health sites "
                              "since Aug 2023 — do not promise them")

    # CLS + render blocking
    for m in re.finditer(r"<img\b[^>]*>", html, re.I):
        tag = m.group(0)
        if re.search(r"\balt\s*=", tag) is None:
            add("warn", p, 0, "<img> without alt")
        if not (re.search(r"\bwidth\s*=", tag) and re.search(r"\bheight\s*=", tag)):
            add("warn", p, 0, "<img> without width+height (layout shift risk)")
    for m in re.finditer(r"<script\b[^>]*src=[^>]*>", head, re.I):
        tag = m.group(0)
        if not (re.search(r"\bdefer\b", tag) or re.search(r"\basync\b", tag)):
            add("error", p, 0, "render-blocking <script src> in <head> without defer/async (LCP)")
    for m in re.finditer(r"@font-face\s*\{([^}]*)\}", html, re.I | re.S):
        if "font-display" not in m.group(1):
            add("warn", p, 0, "@font-face without font-display (FOIT/CLS)")


def check_crawl(root: Path, pages: list[Path], canon: str) -> None:
    robots = root / "robots.txt"
    sitemap = root / "sitemap.xml"
    if canon:
        if not robots.exists():
            add("error", root, 0, "canonical URL declared but robots.txt missing")
        if not sitemap.exists():
            add("error", root, 0, "canonical URL declared but sitemap.xml missing")
    if sitemap.exists():
        try:
            tree = ET.parse(sitemap)
            listed = {loc.text for loc in tree.iter()
                      if loc.tag.endswith("lastmod") is False and loc.tag.endswith("loc")}
        except Exception as e:
            add("error", sitemap, 0, f"sitemap.xml does not parse: {e}")
            listed = set()
        if not listed:
            add("error", sitemap, 0, "sitemap.xml has no <loc> entries")
        names = {u.rstrip("/").rsplit("/", 1)[-1] for u in listed}
        for pg in pages:
            if pg.name not in names and pg.name != "index.html":
                add("error", pg, 0, "page missing from sitemap.xml")
        for loc in listed:
            if not (loc or "").startswith(("http://", "https://")):
                add("warn", sitemap, 0, f"sitemap loc is not an absolute URL: {loc}")
    if robots.exists():
        txt = robots.read_text(encoding="utf-8", errors="replace")
        if "sitemap" not in txt.lower():
            add("warn", robots, 0, "robots.txt does not declare a Sitemap: line")
        if re.search(r"User-agent:\s*\*\s*\n\s*Disallow:\s*/\s*$", txt):
            add("error", robots, 0, "robots.txt disallows everything")


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = {a for a in sys.argv[1:] if a.startswith("--")}
    if not args:
        print(__doc__)
        return 2
    root = Path(args[0]).resolve()
    if not root.exists():
        print(f"error: {root} does not exist")
        return 2
    pages = load_pages(root)
    seen: dict[str, str] = {}
    canon = ""
    for pg in pages:
        html = pg.read_text(encoding="utf-8", errors="replace")
        m = re.search(r"<link[^>]+rel=[\"']canonical[\"'][^>]*href=[\"']([^\"']+)", head_of(html), re.I)
        if m and m.group(1).startswith("http"):
            canon = m.group(1)
        check_page(pg, seen)
    check_crawl(root if root.is_dir() else root.parent, pages, canon)
    add("info", root, 0, f"build date for sitemap <lastmod>: {date.today().isoformat()}")

    errors = [i for i in issues if i["level"] == "error"]
    warns = [i for i in issues if i["level"] == "warn"]
    infos = [i for i in issues if i["level"] == "info"]
    if "--json" in flags:
        print(json.dumps({"root": str(root), "errors": errors, "warnings": warns,
                          "infos": infos, "pass": not errors}, indent=2))
        return 0 if not errors else 1
    for i in issues:
        tag = {"error": "ERROR  ", "warn": "WARNING", "info": "info   "}[i["level"]]
        print(f"{tag} {i['file']}:{i['line']}  {i['msg']}")
    n_pages = len(pages)
    print(f"\n{n_pages} page(s) — {len(errors)} errors, {len(warns)} warnings")
    print(f"RESULT: {'PASS' if not errors else 'FAIL'}")
    if "--quiet" not in flags:
        pass
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
