#!/usr/bin/env python3
"""qa_check.py — static integrity gate for redesigned page folders.

Checks HTML structure (balanced tags, duplicate ids), meta/lang, placeholder
leftovers, broken relative assets and internal links, CSS brace balance + url()
targets, JS syntax (via node --check when available), overflow-risk patterns,
and thin-content / orphan-heading warnings.

Exit codes: 0 = pass (warnings may exist), 1 = errors found, 2 = usage error.
Stdlib only. Usage:
    python qa_check.py <pages-folder> [--json] [--quiet]
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
        "param", "source", "track", "wbr"}
PLACEHOLDER_ERRORS = ["lorem ipsum", "【", "待补充"]
PLACEHOLDER_WARN = ["todo", "fixme", "tbd"]
SKIP_TEXT_PARENTS = {"script", "style"}

issues: list[dict] = []


def add(level: str, file: Path, line: int, msg: str) -> None:
    issues.append({"level": level, "file": str(file), "line": line, "msg": msg})


class PageParser(HTMLParser):
    """Tracks tag balance, duplicate ids, links, visible text, placeholders."""

    def __init__(self, path: Path):
        super().__init__(convert_charrefs=True)
        self.path = path
        self.stack: list[tuple[str, int]] = []
        self.stack_tags = {"div", "section", "main", "aside", "nav", "header", "footer",
                           "table", "ul", "ol", "form", "article"}
        self.ids: dict[str, int] = {}
        self.refs: list[tuple[str, int, str]] = []  # (attr, line, value)
        self.skip_depth = 0
        self.text: list[str] = []
        self.headings: list[tuple[str, int, bool]] = []  # (tag, line, had_text)
        self._h_text = 0

    # -- helpers --------------------------------------------------------
    def _check_placeholder(self, text: str, line: int, in_code: bool) -> None:
        low = text.lower()
        for p in PLACEHOLDER_ERRORS:
            if p in text or p in low:
                add("error", self.path, line, f"placeholder leftover {p!r} in text")
        if in_code:
            return
        for p in ["undefined", "nan"]:
            if re.search(rf"\b{p}\b", low):
                add("error", self.path, line, f"literal {p!r} visible in page text")
        for p in PLACEHOLDER_WARN:
            if p in low:
                add("warn", self.path, line, f"unfinished-work marker {p.upper()!r} in text")

    # -- parser events ---------------------------------------------------
    def handle_starttag(self, tag: str, attrs) -> None:
        line = self.getpos()[0]
        attrs_d = dict(attrs)
        if tag in SKIP_TEXT_PARENTS:
            self.skip_depth += 1
        if tag in ("div", "section", "main", "aside", "nav", "header", "footer",
                   "table", "ul", "ol", "form", "article"):
            self.stack.append((tag, line))
        if tag == "html" and "lang" not in attrs_d:
            add("error", self.path, line, "<html> missing lang attribute")
        if tag == "meta" and attrs_d.get("name") == "viewport":
            pass  # presence verified by regex on the raw source afterwards
        i = attrs_d.get("id")
        if i:
            if i in self.ids:
                add("error", self.path, line, f"duplicate id {i!r} (first at line {self.ids[i]})")
            else:
                self.ids[i] = line
        for a in ("src", "href"):
            v = attrs_d.get(a)
            if v and not v.startswith(("#", "mailto:", "tel:", "data:", "http://", "https://", "javascript:")):
                self.refs.append((a, line, v))
        if tag == "img" and not attrs_d.get("alt", "").strip():
            add("warn", self.path, line, "<img> without alt text")
        if re.match(r"^h[1-6]$", tag):
            self._h_text = 0

    def handle_startendtag(self, tag, attrs):
        # self-closing syntax: only valid for void elements; others get flagged
        self.handle_starttag(tag, attrs)
        if tag not in VOID and tag not in SKIP_TEXT_PARENTS and tag in self.stack_tags:
            add("error", self.path, self.getpos()[0], f"<{tag}/> self-closing non-void tag")

    def handle_endtag(self, tag: str) -> None:
        line = self.getpos()[0]
        if tag in SKIP_TEXT_PARENTS:
            self.skip_depth = max(0, self.skip_depth - 1)
        if tag in ("div", "section", "main", "aside", "nav", "header", "footer",
                   "table", "ul", "ol", "form", "article"):
            if not self.stack:
                add("error", self.path, line, f"closing </{tag}> with empty stack")
                return
            # pop until match, flagging implicitly-closed tags
            while self.stack:
                open_tag, open_line = self.stack.pop()
                if open_tag == tag:
                    break
                add("error", self.path, line,
                    f"</{tag}> closes <{open_tag}> opened at line {open_line} (missing close)")
        if re.match(r"^h[1-6]$", tag):
            self.headings.append((tag, line, self._h_text > 0))

    def handle_data(self, data: str) -> None:
        line = self.getpos()[0]
        if self.skip_depth:
            low = data.lower()
            if "todo" in low or "fixme" in low:
                add("warn", self.path, line, "unfinished-work marker in code block")
            return
        if data.strip():
            self.text.append(data)
            self._h_text += len(data.strip())
            self._check_placeholder(data, line, in_code=False)

    def handle_comment(self, data: str) -> None:
        line = self.getpos()[0]
        self._check_placeholder(data, line, in_code=True)


def check_html(path: Path) -> dict:
    raw = path.read_text(encoding="utf-8", errors="replace")
    parser = PageParser(path)
    try:
        parser.feed(raw)
        parser.close()
    except Exception as e:  # hard parse failure
        add("error", path, parser.getpos()[0], f"HTML parse failure: {e}")
        return {"text_len": 0, "refs": [], "viewport_ok": False}

    for tag, open_line in parser.stack:
        add("error", path, parser.getpos()[0], f"<{tag}> opened at line {open_line} never closed")
    for attr, line, ref in parser.refs:
        target = (path.parent / ref.split("#")[0].split("?")[0]).resolve()
        if not target.exists():
            add("error", path, line, f"{attr}={ref!r} -> missing file {target.name}")

    if not re.search(r'<meta[^>]+name=["\']viewport["\']', raw):
        add("error", path, 1, 'missing <meta name="viewport">')
    # lang is already checked by the parser event — don't duplicate it.

    text_len = len(" ".join(parser.text).strip())
    if text_len < 400:
        add("warn", path, 1, f"very little visible text ({text_len} chars) — possible empty page")
    # orphan headings: heading with no text content (empty header block)
    for tag, line, had_text in parser.headings:
        if not had_text:
            add("warn", path, line, f"<{tag}> has no text content")

    # overflow-risk patterns in inline styles and markup
    for m in re.finditer(r'(?<![-\w])width\s*:\s*(\d{3,})\s*px', raw):
        w = int(m.group(1))
        if w >= 900:
            line = raw[: m.start()].count("\n") + 1
            add("warn", path, line, f"fixed width {w}px on an element (overflow risk; use max-width)")
    return {"text_len": text_len, "refs": parser.refs}


def check_css(path: Path) -> None:
    raw = path.read_text(encoding="utf-8", errors="replace")
    if raw.count("{") != raw.count("}"):
        add("error", path, 1, f"unbalanced braces: {raw.count('{')} open vs {raw.count('}')} close")
    for m in re.finditer(r"url\(\s*['\"]?([^'\")]+)['\"]?\s*\)", raw):
        ref = m.group(1).strip()
        if ref.startswith(("data:", "http://", "https://")):
            continue
        target = (path.parent / ref).resolve()
        if not target.exists():
            line = raw[: m.start()].count("\n") + 1
            add("error", path, line, f"css url({ref!r}) -> missing file")
    for m in re.finditer(r'(?<![-\w])width\s*:\s*(\d{3,})\s*px', raw):
        w = int(m.group(1))
        if w >= 900:
            line = raw[: m.start()].count("\n") + 1
            add("warn", path, line, f"fixed width {w}px in CSS (overflow risk; use max-width)")


def check_js(path: Path) -> None:
    raw = path.read_text(encoding="utf-8", errors="replace")
    if re.search(r"\bTODO\b|\bFIXME\b", raw):
        add("warn", path, 1, "unfinished-work marker in JS")
    node = shutil_which("node")
    if node:
        r = subprocess.run([node, "--check", str(path)], capture_output=True, text=True)
        if r.returncode != 0:
            first = (r.stderr or "").strip().splitlines()
            add("error", path, 1, f"JS syntax error: {first[0] if first else 'unknown'}")


def shutil_which(name: str):
    from shutil import which
    return which(name)


# --- static mapping of browser-measured layout failures --------------------
# These rules encode the dynamic failures layout_probe.py / a real browser
# finds, so a static run predicts the same verdict:
#   F1  fixed-width table without a scroll container  -> horizontal page
#       scroll on small screens (proven: 920px table in a 375px viewport)
#   F2a canvas capped at a phone width with no desktop breakpoint
#       -> skinny centered column, dead gutters at >=1024px
#   F2b left-hugging mid-width canvas (no centering, no breakpoint)
#       -> dead right gutter on wide monitors
CANVAS_SEL = re.compile(
    r"^(?:body|html|main|\#app|\#root|\.app\b|\.canvas\b|\.layout\b|\.shell\b"
    r"|\.page\b|\.grid\b|\.container\b|\.wrapper\b)")


def extract_media_blocks(raw: str):
    """Split CSS into (base, [(min_width_px, inner_css)])."""
    blocks, base = [], raw
    while True:
        m = re.search(r"@media([^{]*)\{", base)
        if not m:
            break
        start, depth, i = m.end(), 1, m.end()
        while i < len(base) and depth:
            if base[i] == "{":
                depth += 1
            elif base[i] == "}":
                depth -= 1
            i += 1
        inner = base[start:i - 1]
        mw = re.search(r"min-width\s*:\s*(\d+)px", m.group(1))
        blocks.append((int(mw.group(1)) if mw else 0, inner))
        base = base[:m.start()] + base[i:]
    return base, blocks


def parse_css_rules(css_files: list[Path]):
    """Return (rules, min_widths): rules = (file, line, selector, decls,
    mq_min_width or 0); min_widths = every @media min-width breakpoint."""
    rules: list[tuple[Path, int, str, str, int]] = []
    min_widths: list[int] = []
    for f in css_files:
        raw = f.read_text(encoding="utf-8", errors="replace")
        raw = re.sub(r"/\*.*?\*/", "", raw, flags=re.S)
        for mw in re.finditer(r"min-width\s*:\s*(\d{3,})px", raw):
            min_widths.append(int(mw.group(1)))
        base, blocks = extract_media_blocks(raw)
        chunks = [(base, 0)] + [(inner, mw) for mw, inner in blocks]
        for text, mq in chunks:
            for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", text):
                sel = " ".join(m.group(1).split())
                line = text[: m.start()].count("\n") + 1
                rules.append((f, line, sel, m.group(2), mq))
    return rules, min_widths


class TableAncestry(HTMLParser):
    """Collects, per <table>, the class sets of the table and its ancestors."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack: list[set] = []
        self.tables: list[set] = []

    def handle_starttag(self, tag, attrs):
        cls = set((dict(attrs).get("class") or "").split())
        if tag == "table":
            own = cls | (set().union(*self.stack) if self.stack else set())
            self.tables.append(own)
        if tag not in VOID:
            self.stack.append(cls)

    def handle_endtag(self, tag):
        if tag not in VOID and self.stack:
            self.stack.pop()


class RailChildren(HTMLParser):
    """Counts direct element children of rail/sidebar roots (density proxy:
    a rail packing >=4 top-level modules rarely fits a 900px-tall viewport).
    Also notes data-probe-allow-scroll markers."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack: list[dict] = []
        self.counts: list[int] = []
        self.marker = False

    def handle_starttag(self, tag, attrs):
        attrs_d = dict(attrs)
        cls = attrs_d.get("class") or ""
        root_idx = next((i for i, e in enumerate(self.stack) if e.get("rail_root")), None)
        if root_idx is None:
            if tag == "aside" or re.search(r"rail|sidebar|sidenav", cls, re.I):
                self.stack.append({"rail_root": True, "count": 0,
                                   "marker": "data-probe-allow-scroll" in attrs_d})
            elif tag not in VOID:
                self.stack.append({"rail_root": False, "count": 0})
            return
        if tag not in VOID:
            if len(self.stack) - 1 == root_idx:
                self.stack[root_idx]["count"] += 1
            self.stack.append({"rail_root": False, "count": 0})

    def handle_endtag(self, tag):
        if tag not in VOID and self.stack:
            e = self.stack.pop()
            if e.get("rail_root"):
                self.counts.append(e["count"])
                self.marker = self.marker or bool(e.get("marker"))


def check_layout_static(root: Path, html_files: list[Path], css_files: list[Path],
                        js_files: list[Path] | None = None) -> None:
    if not css_files:
        return
    rules, min_widths = parse_css_rules(css_files)
    has_desktop_mq = any(mw >= 900 for mw in min_widths)

    # containment classes: any class whose rule clips horizontal overflow
    containment: set[str] = set()
    for _f, _l, sel, decls, _mq in rules:
        if re.search(r"overflow(?:-x)?\s*:\s*(?:auto|scroll|hidden|clip)", decls):
            containment.update(re.findall(r"\.([A-Za-z0-9_-]+)", sel))

    # F1 — fixed-width table with no scroll container
    table_chains: list[set] = []
    for f in html_files:
        p = TableAncestry()
        try:
            p.feed(f.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            continue
        table_chains.extend(p.tables)  # each entry: table's own ∪ ancestor classes
    any_contained = any(t & containment for t in table_chains) if table_chains else False
    uncontained = []
    for f, line, sel, decls, mq in rules:
        if mq >= 900:  # desktop-scoped widths cannot break a 375px phone
            continue
        for m in re.finditer(r"(?<![-\w])width\s*:\s*(\d{3,})px", decls):
            if int(m.group(1)) >= 500 and re.search(r"table", sel, re.I):
                uncontained.append((f, line, sel, int(m.group(1))))
                break
    for f, line, sel, w in uncontained:
        if table_chains and any_contained:
            continue  # at least one table sits in a proper scroll container
        add("error", f, line,
            f"table rule {sel!r} sets fixed width {w}px with no overflow-x "
            f"scroll container — page will scroll horizontally on small screens; "
            f"wrap the table in a div with overflow-x:auto and use width:100% + min-width")

    # F2a / F2b — canvas dead-space rules
    if not has_desktop_mq:
        skinny, hugging = [], []
        for f, line, sel, decls, mq in rules:
            if mq:  # only unconditional (base) canvas rules count
                continue
            if not CANVAS_SEL.match(sel):
                continue
            mw = re.search(r"(?<![-\w])max-width\s*:\s*(\d{2,4})px", decls)
            if not mw:
                continue
            w = int(mw.group(1))
            centered = bool(re.search(r"margin(?:-inline|-left|-right)?\s*:[^;]*auto", decls))
            if w <= 720:
                skinny.append((f, line, sel, w))
            elif w <= 1200 and not centered:
                hugging.append((f, line, sel, w))
        if skinny:
            f, line, sel, w = min(skinny, key=lambda x: x[3])
            add("error", f, line,
                f"canvas {sel!r} caps at {w}px with no desktop breakpoint (min-width "
                f">=900px media query) — the page renders as a phone column with dead "
                f"gutters on desktop; add a >=1024px desktop shell or widen the canvas")
        if hugging:
            f, line, sel, w = min(hugging, key=lambda x: x[3])
            add("error", f, line,
                f"canvas {sel!r} caps at {w}px without centering (margin auto) and with "
                f"no desktop breakpoint — dead right gutter on wide monitors; center it "
                f"or let it fill the viewport")

    # F3 — viewport-height rail/sidebar without adequate height degradation
    # (static map of the probe's rail-height check: content taller than the
    # viewport gets cut off on 900/768px laptops)
    css_all_raw = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in css_files)
    ladder_bps = [int(m) for m in re.findall(r"@media[^{]*max-height\s*:\s*(\d{3,4})px", css_all_raw)]
    adequate_ladder = any(bp <= 768 for bp in ladder_bps)  # degrades to smallest laptops
    rail_children, rail_marker = 0, False
    for f in html_files:
        p = RailChildren()
        try:
            p.feed(f.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            continue
        rail_children = max([rail_children] + p.counts)
        rail_marker = rail_marker or p.marker
    sel_groups: dict[str, list] = {}
    for f, line, sel, decls, mq in rules:
        sel_groups.setdefault(sel, []).append((f, line, decls))
    for sel, entries in sel_groups.items():
        if not (re.search(r"rail|sidebar|sidenav", sel, re.I) or sel.strip() == "aside"):
            continue
        decls = ";".join(d for _f, _l, d in entries)
        pinned = (re.search(r"(?<![-\w])height\s*:\s*100(?:vh|dvh|svh|%)", decls)
                  or (re.search(r"(?<![-\w])top\s*:\s*0", decls)
                      and re.search(r"(?<![-\w])bottom\s*:\s*0", decls))
                  or re.search(r"(?<![-\w])inset\s*:\s*0", decls))
        if not pinned:
            continue
        if adequate_ladder or rail_marker or rail_children < 4:
            continue
        f0, line0, _ = entries[0]
        bps = sorted(ladder_bps, reverse=True)
        add("error", f0, line0,
            f"rail {sel!r} pins to viewport height while packing {rail_children} modules, "
            f"but its max-height degradation ladder "
            f"({bps if bps else 'none'}) stops above 768px — rail content taller than a "
            f"900px-tall viewport gets cut off; hide further modules at breakpoints "
            f">= 768px (e.g. @media (max-height: 900px)) until the rail fits, or mark the "
            f"rail element data-probe-allow-scroll")

    # F4 — scroll-gated reveal: content hidden until IntersectionObserver adds an
    # "in"-style class. Invisible in full-page screenshots, print, and crawlers.
    # (Proven defect: a blind benchmark build blanked entire sections this way while
    # BOTH automated gates passed; only the full-page screenshot review caught it.)
    UNHIDE = {"in", "visible", "show", "shown", "is-visible", "revealed", "appear", "active"}
    js_raw = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in (js_files or []))
    html_raw = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in html_files)
    if "IntersectionObserver" in js_raw and "data-qa-allow-reveal" not in html_raw:
        hidden: dict[str, tuple[Path, int]] = {}
        for f, line, sel, decls, mq in rules:
            if mq:
                continue
            base = sel.split(",")[-1].strip()
            if "::" in base or re.match(r"^(\d+%|from|to)$", base):
                continue  # pseudo-elements / @keyframes frames
            classes = re.findall(r"\.([A-Za-z0-9_-]+)", base)
            if not classes:
                continue
            if re.search(r"(?:^|;)\s*opacity\s*:\s*0\s*(?:;|$)", decls.strip() + ";"):
                hidden.setdefault(classes[-1], (f, line))
        for s, (f, line) in hidden.items():
            if s not in ("reveal", "fade", "animate") and not re.search(rf"\b{s}\b", js_raw):
                continue
            partnered = False
            for _f2, _l2, sel2, decls2, _mq2 in rules:
                toks = set(re.findall(r"\.([A-Za-z0-9_-]+)", sel2.split(",")[-1]))
                if s not in toks or not (toks & UNHIDE):
                    continue
                d2 = decls2.strip() + ";"
                restores = (re.search(r"(?:^|;)\s*opacity\s*:\s*(?!0(\s|;|$))[\d.]+\s*(?:;|$)", d2)
                            or "visibility: visible" in d2 or "transform: none" in d2)
                if restores:
                    partnered = True
                    break
            if partnered:
                add("error", f, line,
                    f"scroll-gated reveal: '.{s}' hides content until JS adds the reveal "
                    f"class — invisible in full-page screenshots, print and crawlers "
                    f"(a reduced-motion un-hide does NOT fix this); use a one-shot load "
                    f"animation (CSS animation with forwards fill) or remove the "
                    f"hidden-by-default state. If this is a deliberate click-toggled "
                    f"widget, mark the element data-qa-allow-reveal")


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

    # accept a single file or a folder
    if root.is_file():
        html_files = [root]
        css_files = sorted(root.parent.rglob("*.css"))
        js_files = sorted(root.parent.rglob("*.js"))
    else:
        html_files = sorted(root.rglob("*.html"))
        css_files = sorted(root.rglob("*.css"))
        js_files = sorted(root.rglob("*.js"))
    if not html_files:
        print(f"error: no .html files under {root}")
        return 2

    import tempfile
    with tempfile.TemporaryDirectory(prefix="qa_inline_") as tmp:
        # Single-file deliverables carry inline <style>/<script>; extract them so the
        # CSS/JS checks (F1-F4) see the same code an external-asset project would.
        def _inline(h: Path, tag: str):
            raw = h.read_text(encoding="utf-8", errors="replace")
            for m in re.finditer(rf"<{tag}(\s[^>]*)?>(.*?)</{tag}>", raw, re.S | re.I):
                attrs = m.group(1) or ""
                if tag == "script":
                    if re.search(r"\bsrc\s*=", attrs):
                        continue
                    t = re.search(r'\btype\s*=\s*["\']([^"\']+)["\']', attrs)
                    if t and not re.search(r"(javascript|ecmascript|module)", t.group(1), re.I):
                        continue
                yield m.group(2)

        for h in html_files:
            for i, code in enumerate(_inline(h, "style"), 1):
                p = Path(tmp) / f"inline_{h.stem}_{i}.css"
                p.write_text(code, encoding="utf-8")
                css_files.append(p)
            for i, code in enumerate(_inline(h, "script"), 1):
                p = Path(tmp) / f"inline_{h.stem}_{i}.js"
                p.write_text(code, encoding="utf-8")
                js_files.append(p)

        for f in html_files:
            info = check_html(f)
            add("info", f, 0, f"visible text {info['text_len']} chars, {len(info['refs'])} relative refs")
        for f in css_files:
            check_css(f)
        for f in js_files:
            check_js(f)
        check_layout_static(root, html_files, css_files, js_files)

    errors = [i for i in issues if i["level"] == "error"]
    warns = [i for i in issues if i["level"] == "warn"]
    infos = [i for i in issues if i["level"] == "info"]

    if "--json" in flags:
        print(json.dumps({"root": str(root), "errors": errors, "warnings": warns,
                          "pass": not errors}, indent=2))
    elif "--quiet" not in flags:
        for i in errors:
            print(f"ERROR   {i['file']}:{i['line']}  {i['msg']}")
        for i in warns:
            print(f"WARNING {i['file']}:{i['line']}  {i['msg']}")
        for i in infos:
            print(f"info    {i['file']}          {i['msg']}")
        print(f"\n{len(html_files)} html, {len(css_files)} css, {len(js_files)} js — "
              f"{len(errors)} errors, {len(warns)} warnings")
        print("RESULT: PASS" if not errors else "RESULT: FAIL")

    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
