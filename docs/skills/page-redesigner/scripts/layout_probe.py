#!/usr/bin/env python3
"""layout_probe.py — browser-measured layout integrity probe.

Drives the `agent-browser` CLI (headless) to verify, for every page × viewport:
  - no horizontal page scroll (scrollWidth > clientWidth)
  - no element's bounding box exits the viewport (elements clipped by inner
    containers like marquees/scroll areas, and fully off-screen hidden elements,
    are skipped; root-level overflow containment is not treated as clipping)
  - fixed side panels (.rail / .sidebar / aside / [data-probe="panel"]) fit the
    viewport height — flagged even when they internally scroll, unless the
    element carries data-probe-allow-scroll
  - screen coverage: ≥60% of the first viewport must be covered by painted
    surface (text leaves, media, controls, non-transparent backgrounds — the
    page background itself does not count). A narrow content column floating
    in an empty page is a FAIL; escape with data-probe-ignore-coverage on <body>
  - console errors on load
  - very thin rendered pages (likely empty areas)

Exit codes: 0 = pass, 1 = failures, 2 = usage error, 3 = agent-browser missing.
Usage:
    python layout_probe.py <pages-folder | page.html | http://url> [--viewports 1440x900,...] [--shots DIR]
    python layout_probe.py <pages-folder> --devices phone,tablet,laptop,desktop   # or --devices all
    python layout_probe.py http://127.0.0.1:4173 --devices all   # built app on a preview server
    python layout_probe.py <target> --settle 1500   # wait for async data before measuring (integrity rule 12)
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

DEFAULT_VIEWPORTS = ["1440x900", "1366x768", "1024x768", "375x812"]

# Device-class matrix (CSS-pixel viewports). Sizes follow the 2025-26 Statcounter
# distribution: desktop 1920x1080 + 1366x768 cover ~half of desktop; phones span
# 360-430 CSS px width; tablets sit between. Includes landscape phone and tablet
# portrait/landscape so rotation bugs surface.
DEVICE_PRESETS = {
    "phone":   ["360x800", "375x667", "390x844", "412x915", "430x932", "844x390"],
    "tablet":  ["768x1024", "820x1180", "1024x768", "1024x1366"],
    "laptop":  ["1280x720", "1366x768", "1440x900", "1536x864"],
    "desktop": ["1920x1080", "2560x1440"],
}

# First-viewport coverage floor ("cover the major portion of the screen").
COVERAGE_MIN = 0.60

# Runs in the page: finds overflow offenders + panels + basic stats.
PROBE_JS = r"""
(() => {
  const d = document.documentElement, vw = d.clientWidth;
  const clipped = (el) => {
    // Walk ancestors BELOW body: root-level overflow-x: clip containment is
    // intentional and must not mask real exits; inner clipping containers
    // (marquees, off-canvas panels, scroll areas) legitimately hide content.
    let p = el.parentElement;
    while (p && p !== document.body) {
      const s = getComputedStyle(p);
      if (/(auto|scroll|hidden|clip)/.test(s.overflowX + s.overflowY)) return true;
      p = p.parentElement;
    }
    return false;
  };
  const bad = [];
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (r.right <= 0) continue;  // fully off-screen left: hidden by design (skip links, off-canvas)
    if (r.right > vw + 1 || r.left < -1) {
      if (clipped(el)) continue;
      if (el.ownerSVGElement) continue;  // svg children are clipped by their <svg> parent
      const cls = typeof el.className === 'string' ? el.className.split(' ')[0].slice(0, 40) : '';
      if (bad.length < 8) bad.push(el.tagName.toLowerCase() + (cls ? '.' + cls : '') + ' right=' + Math.round(r.right) + ' left=' + Math.round(r.left));
      else break;
    }
  }
  const panels = [];
  for (const el of document.querySelectorAll('.rail, .sidebar, aside, [data-probe="panel"]')) {
    if (getComputedStyle(el).display === 'none') continue;
    panels.push({
      sel: String(el.className || el.tagName).slice(0, 40),
      sh: el.scrollHeight, ch: el.clientHeight,
      allow: el.hasAttribute('data-probe-allow-scroll')
    });
  }
  // Screen-coverage: fraction of the first viewport covered by painted surface —
  // elements with their own text, media/controls, or a non-transparent background.
  // body/html background is excluded, so a narrow column on a wide screen reports
  // honestly as dead space. Grid-sampled 24x14 for speed and stability.
  const vh = d.clientHeight;
  const covSkip = document.body.hasAttribute('data-probe-ignore-coverage');
  let coverage = null;
  if (!covSkip) {
    const rects = [];
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6 || r.bottom <= 0 || r.top >= vh) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || parseFloat(s.opacity || '1') < 0.05) continue;
      const ownText = Array.from(el.childNodes).some(
        n => n.nodeType === 3 && n.textContent.trim().length > 1);
      const media = /^(IMG|SVG|CANVAS|VIDEO|PICTURE|BUTTON|INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
      let hasBg = false;
      const bg = s.backgroundColor;
      if (bg && bg !== 'transparent' && !/none/.test(bg)) {
        const m = bg.match(/rgba?\(([^)]+)\)/);
        if (!m) hasBg = true;
        else {
          const parts = m[1].split(',').map(v => parseFloat(v.trim()));
          const a = parts.length === 4 ? parts[3] : 1;
          hasBg = a > 0.05;
        }
      }
      if (ownText || media || hasBg) rects.push([r.left, r.top, r.right, r.bottom]);
    }
    const NX = 24, NY = 14;
    let hit = 0, tot = 0;
    for (let i = 0; i < NX; i++) for (let j = 0; j < NY; j++) {
      const x = (i + 0.5) * vw / NX, y = (j + 0.5) * vh / NY;
      tot++;
      for (const q of rects) {
        if (x >= q[0] && x <= q[2] && y >= q[1] && y <= q[3]) { hit++; break; }
      }
    }
    coverage = tot ? hit / tot : 0;
  }
  return JSON.stringify({
    vw, sw: d.scrollWidth,
    hscroll: d.scrollWidth > vw + 1,
    bad, panels, coverage, covSkip,
    textLen: (document.body.innerText || '').replace(/\s+/g, ' ').length
  });
})()
"""


def ab(*args: str, timeout: int = 90) -> subprocess.CompletedProcess:
    return subprocess.run(["agent-browser", *args], capture_output=True, text=True,
                          timeout=timeout)


def parse_json(stdout: str) -> dict:
    """agent-browser prints the eval result, possibly JSON-quoted; extract the object."""
    s = stdout.strip()
    if s.startswith('"'):
        s = json.loads(s)  # unquote the outer JSON string
    start, end = s.find("{"), s.rfind("}")
    if start == -1 or end == -1:
        raise ValueError(f"no JSON object in eval output: {s[:120]!r}")
    return json.loads(s[start:end + 1])


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = sys.argv[1:]
    if not args:
        print(__doc__)
        return 2
    target_arg = args[0]
    is_url = target_arg.startswith(("http://", "https://"))
    target = None if is_url else Path(target_arg).resolve()
    shots_dir = None
    if "--shots" in flags:
        shots_dir = Path(flags[flags.index("--shots") + 1]).resolve()
        shots_dir.mkdir(parents=True, exist_ok=True)
    viewports = DEFAULT_VIEWPORTS
    vp_label = "default"
    settle_ms = "700"  # data-driven apps: pass --settle 1500+ so async content lands
    if "--settle" in flags:
        settle_ms = str(int(float(flags[flags.index("--settle") + 1])))
    if "--viewports" in flags:
        viewports = flags[flags.index("--viewports") + 1].split(",")
        vp_label = "custom"
    elif "--devices" in flags:
        want = flags[flags.index("--devices") + 1].split(",")
        classes = list(DEVICE_PRESETS) if want == ["all"] else want
        unknown = [c for c in classes if c not in DEVICE_PRESETS]
        if unknown:
            print(f"error: unknown device class(es) {unknown}; choose from "
                  f"{list(DEVICE_PRESETS)} or 'all'")
            return 2
        viewports = [vp for c in classes for vp in DEVICE_PRESETS[c]]
        vp_label = "device matrix: " + " ".join(classes)

    if not shutil.which("agent-browser"):
        print("SKIPPED: agent-browser CLI not found on PATH.")
        print("Install: npm install -g agent-browser && agent-browser install")
        print("Until then, do the manual fallback in references/qa-checklist.md §4.")
        return 3

    if is_url:
        jobs = [(target_arg, target_arg)]     # a built app on a preview server
    else:
        htmls = sorted(target.rglob("*.html")) if target.is_dir() else [target]
        htmls = [p for p in htmls if not p.name.startswith("_")]
        if not htmls:
            print(f"error: no .html pages under {target}")
            return 2
        jobs = [(p.as_uri(), p.name) for p in htmls]

    failures: list[str] = []
    console_seen: list[str] = []
    cov_log: dict[str, list] = {}

    for open_arg, name in jobs:
        # fresh browser per page: agent-browser accumulates console errors across
        # loads in one session, smearing one page's crash over later measurements
        ab("close")
        for vp in viewports:
            w, h = (int(x) for x in vp.lower().split("x"))
            ab("set", "viewport", str(w), str(h))
            r = ab("open", open_arg)
            if r.returncode != 0:
                failures.append(f"{name}@{vp}: failed to open ({(r.stderr or r.stdout).strip()[:120]})")
                continue
            ab("wait", settle_ms)
            try:
                data = parse_json(ab("eval", PROBE_JS).stdout)
            except Exception as e:
                failures.append(f"{name}@{vp}: probe eval failed ({e})")
                continue

            label = f"{name}@{vp}"
            if data["hscroll"]:
                failures.append(f"{label}: horizontal page scroll (scrollWidth {data['sw']} > {data['vw']})")
            for b in data["bad"]:
                failures.append(f"{label}: element exits viewport → {b}")
            for p in data["panels"]:
                if p["sh"] > p["ch"] + 2 and not p["allow"]:
                    failures.append(f"{label}: panel '.{p['sel'][:24]}' overflows height "
                                    f"({p['sh']}px content vs {p['ch']}px viewport) — degrade or mark data-probe-allow-scroll")
            if data["textLen"] < 400:
                failures.append(f"{label}: page renders only {data['textLen']} chars of text — likely empty areas")
            cov = data.get("coverage")
            if cov is not None and cov < COVERAGE_MIN:
                failures.append(f"{label}: first-viewport coverage {cov * 100:.0f}% < "
                                f"{COVERAGE_MIN * 100:.0f}% — dead screen area; widen the canvas, use "
                                f"full-bleed content bands, or justify body[data-probe-ignore-coverage]")
            elif cov is not None:
                cov_log.setdefault(name, []).append((vp, cov))

            cr = ab("errors")
            errs = [ln for ln in (cr.stdout or "").strip().splitlines()
                    if ln.strip() and not ln.strip().startswith(("✓", "No ", "0 "))]
            if errs:
                for ln in errs[-4:]:
                    failures.append(f"{label}: console {ln.strip()[:140]}")
            console_seen.extend(errs)

            if shots_dir:
                safe = "".join(c if c.isalnum() else "-" for c in name)[:40].strip("-")
                ab("screenshot", str(shots_dir / f"{safe}-{vp}.png"))

    n_checks = len(jobs) * len(viewports)
    for f in failures:
        print(f"FAIL    {f}")
    # per-class rollup when running the device matrix
    if vp_label.startswith("device matrix"):
        for cls, vps in DEVICE_PRESETS.items():
            if all(vp in viewports for vp in vps):
                cls_fail = [f for f in failures
                            if any(f"@{vp}" in f for vp in vps)]
                status = "ok" if not cls_fail else f"{len(cls_fail)} failures"
                print(f"  [{cls:7}] {len(vps)} viewports — {status}")
    # coverage rollup (pages that passed the floor)
    if cov_log:
        for pg, vals in cov_log.items():
            lo = min(v for _, v in vals)
            avg = sum(v for _, v in vals) / len(vals)
            print(f"  coverage {pg}: min {lo * 100:.0f}%  avg {avg * 100:.0f}% "
                  f"across {len(vals)} viewports (floor {COVERAGE_MIN * 100:.0f}%)")
    print(f"\nprobed {len(jobs)} pages × {len(viewports)} viewports ({vp_label}) "
          f"= {n_checks} loads — {len(failures)} failures, {len(console_seen)} console errors")
    print("RESULT: PASS" if not failures else "RESULT: FAIL")
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
