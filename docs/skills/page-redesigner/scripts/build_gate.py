#!/usr/bin/env python3
"""build_gate.py — framework-mode quality gate (the FIRST gate in the QA protocol).

Detects the project type from package.json, runs the checks that must all exit 0
before any delivery claim, prints a compact report + bundle chunk sizes:

  1. typecheck  — tsc --noEmit (Vite projects; Next does it inside `next build`)
  2. lint       — npm run lint, when a lint script exists (errors fail, warnings pass)
  3. build      — npm run build (vite build / next build), the production artifact

Also greps the single-point API rule (react-architecture.md §2): `fetch(` outside
lib/api and hardcoded hosts outside the API layer are reported as errors.

Usage:
    python build_gate.py <project-root> [--skip-lint] [--no-grep]
Exit codes: 0 = pass, 1 = failures found, 2 = usage/not a JS project.
"""
from __future__ import annotations

import gzip
import json
import re
import subprocess
import sys
from pathlib import Path

CHUNK_BUDGET_KB = {"initial": 150, "lazy": 200}


def run(cmd: list[str], cwd: Path, timeout: int) -> tuple[int, str]:
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)
        out = (r.stdout or "") + (r.stderr or "")
        return r.returncode, out
    except subprocess.TimeoutExpired:
        return 124, f"TIMEOUT after {timeout}s: {' '.join(cmd)}"
    except FileNotFoundError:
        return 127, f"command not found: {cmd[0]}"


def last_lines(text: str, n: int = 8) -> str:
    lines = [ln for ln in text.strip().splitlines() if ln.strip()]
    return "\n".join(lines[-n:]) if lines else "(no output)"


def chunk_sizes(dist: Path) -> list[tuple[str, float, float]]:
    """(relative path, raw KB, gzip KB) — budgets are gzip-based (performance.md §1)."""
    out = []
    for p in sorted(dist.rglob("*")):
        if p.suffix in {".js", ".css"} and p.is_file():
            raw = p.read_bytes()
            out.append((str(p.relative_to(dist)), len(raw) / 1024, len(gzip.compress(raw)) / 1024))
    return out


def api_layer_grep(src: Path) -> list[str]:
    """Enforce the single-point API contract (integrity rule 13)."""
    hits: list[str] = []
    skip_dirs = {"node_modules", "dist", ".next", "build"}
    fetch_re = re.compile(r"\bfetch\s*\(")
    host_re = re.compile(r"https?://|localhost:\d+")
    for p in src.rglob("*.ts*"):
        if any(d in p.parts for d in skip_dirs):
            continue
        rel = p.relative_to(src).as_posix()
        in_api_layer = rel.startswith("lib/api")
        text = p.read_text(encoding="utf-8", errors="ignore")
        for i, ln in enumerate(text.splitlines(), 1):
            s = ln.strip()
            if s.startswith("//") or s.startswith("*") or s.startswith("/*"):
                continue
            if not in_api_layer:
                if fetch_re.search(ln):
                    hits.append(f"{rel}:{i}: fetch( outside lib/api → route it through the API layer")
                m = host_re.search(ln)
                if m and "see " not in s.lower():
                    hits.append(f"{rel}:{i}: hardcoded host `{m.group(0)[:40]}` outside lib/api → use env/same-origin")
    return hits


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = sys.argv[1:]
    if not args:
        print(__doc__)
        return 2
    root = Path(args[0]).resolve()
    pkg_path = root / "package.json"
    if not pkg_path.exists():
        print(f"error: {root} has no package.json — not a JS project")
        return 2
    pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
    scripts = pkg.get("scripts", {})
    is_next = "next" in str(pkg.get("dependencies", {})) + str(pkg.get("devDependencies", {}))
    skip_lint = "--skip-lint" in flags
    do_grep = "--no-grep" not in flags
    node_modules = root / "node_modules"
    if not node_modules.exists():
        print("FAIL    node_modules missing — run `npm install` first (the gate never auto-installs)")
        return 1

    failures: list[str] = []
    print(f"build gate → {root.name} ({'next' if is_next else 'vite/spa'})")

    # 1. typecheck (vite projects; next build typechecks itself)
    if not is_next:
        code, out = run(["npx", "tsc", "--noEmit"], root, timeout=300)
        print(f"  typecheck: {'ok' if code == 0 else 'FAIL'}")
        if code != 0:
            failures.append("typecheck (tsc --noEmit):\n" + last_lines(out, 12))
    else:
        print("  typecheck: via next build")

    # 2. lint
    if not skip_lint and "lint" in scripts:
        code, out = run(["npm", "run", "lint"], root, timeout=300)
        # eslint exits 1 on errors, 0 on warnings-only
        print(f"  lint: {'ok' if code == 0 else 'FAIL'}")
        if code != 0:
            failures.append("lint:\n" + last_lines(out, 12))

    # 3. build
    code, out = run(["npm", "run", "build"], root, timeout=600)
    print(f"  build: {'ok' if code == 0 else 'FAIL'}")
    if code != 0:
        failures.append("build:\n" + last_lines(out, 15))

    # chunk sizes vs budgets
    if code == 0:
        dist = root / "dist" if not is_next else root / ".next"
        sizes = chunk_sizes(dist if dist.exists() else root)
        if sizes:
            total = sum(gz for _, _, gz in sizes)
            print(f"  chunks ({len(sizes)} files, {total:.0f} KB gz total, gzip sizes):")
            for name, kb, gz in sorted(sizes, key=lambda x: -x[2])[:10]:
                kind = "initial" if "index" in name or name.count("/") == 0 else "lazy"
                mark = "!" if gz > CHUNK_BUDGET_KB[kind] else " "
                print(f"    {mark} {name}  {gz:.0f} KB gz ({kb:.0f} raw)")
            over = [n for n, _, gz in sizes
                    if gz > CHUNK_BUDGET_KB["lazy"] and ("index" not in n and n.count("/") > 0)]
            if over:
                print(f"  note: {len(over)} chunk(s) over the {CHUNK_BUDGET_KB['lazy']}KB lazy budget — "
                      "justify in notes or split further (performance.md §1–2)")

    # 4. single-point API grep
    if do_grep:
        src = root / "src"
        if src.exists():
            hits = api_layer_grep(src)
            if hits:
                failures.append("single-point API violations:\n  " + "\n  ".join(hits[:10]))
                print(f"  api grep: FAIL ({len(hits)} hits)")
            else:
                print("  api grep: ok (no fetch/host outside lib/api)")

    for f in failures:
        print(f"FAIL    {f}")
    print("\nRESULT: PASS" if not failures else "RESULT: FAIL")
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
