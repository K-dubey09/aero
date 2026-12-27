#!/usr/bin/env python3
"""Live-data server template — copy into the project's outputs/ folder as server.py
and customize DATA SEED + entity names only. Stdlib only (http.server + sqlite3):
no pip installs, runs on any machine with Python 3.10+.

Serves:
  - the static frontend folder (index.html, assets/, sitemap.xml, robots.txt, ...)
  - GET  /api/health            -> {"ok": true, "tables": {"services": 6, ...}}
  - GET  /api/<entity>          -> list of rows (JSON)
  - GET  /api/<entity>/<id>     -> single row or 404
  - POST /api/<entity>          -> insert row (JSON body), returns created row

Entity tables are created on first run from data/seed.json:
  {"services": [ {...}, ... ], "faqs": [ {...} ], "leads": [ ... ]}
Each row gets an auto `id` and the payload is stored verbatim as JSON.

Run: python server.py --static . --seed data/seed.json --port 8787
The frontend fetches /api/<entity> and MUST fall back to its embedded seed when
fetch fails (file:// mode) — see references/live-data-layer.md.
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

MIME = {
    ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
    ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8",
}
ENTITY_RE = re.compile(r"^[a-z][a-z0-9_]{0,40}$")


class Store:
    """SQLite-backed generic JSON store. Entity names validated to [a-z0-9_]."""

    def __init__(self, db_path: Path, seed_path: Path | None, reseed: bool = False):
        db_path.parent.mkdir(parents=True, exist_ok=True)
        # Compute "fresh" BEFORE connecting: sqlite3.connect() creates the file,
        # so a not-exists check after connect is always False and the seed is
        # silently skipped (template bug #3).
        fresh = reseed or not db_path.exists()
        # ThreadingHTTPServer handles each request in its own thread, so the
        # shared connection must opt out of same-thread checking and every use
        # must be serialized (RLock — _exists() is called inside other methods).
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        if seed_path and seed_path.exists() and fresh:
            seed = json.loads(seed_path.read_text(encoding="utf-8"))
            for entity, rows in seed.items():
                if not ENTITY_RE.match(entity):
                    raise SystemExit(f"bad entity name in seed: {entity!r}")
                self.conn.execute(f"DROP TABLE IF EXISTS {entity}")
                self.conn.execute(
                    f"CREATE TABLE {entity} (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)")
                for row in rows:
                    self.conn.execute(f"INSERT INTO {entity} (data) VALUES (?)",
                                      (json.dumps(row, ensure_ascii=False),))
            self.conn.commit()
        elif seed_path and seed_path.exists():
            for entity in json.loads(seed_path.read_text(encoding="utf-8")):
                if ENTITY_RE.match(entity):
                    self.conn.execute(
                        f"CREATE TABLE IF NOT EXISTS {entity} "
                        f"(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)")
            self.conn.commit()

    def counts(self) -> dict:
        with self.lock:
            names = [r[0] for r in self.conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
            return {n: self.conn.execute(f"SELECT COUNT(*) FROM {n}").fetchone()[0] for n in names}

    def list_rows(self, entity: str) -> list | None:
        with self.lock:
            if not ENTITY_RE.match(entity) or not self._exists(entity):
                return None
            return [json.loads(r["data"]) | {"id": r["id"]}
                    for r in self.conn.execute(f"SELECT id, data FROM {entity} ORDER BY id")]

    def get_row(self, entity: str, row_id: int):
        with self.lock:
            if not ENTITY_RE.match(entity) or not self._exists(entity):
                return None
            r = self.conn.execute(f"SELECT id, data FROM {entity} WHERE id=?", (row_id,)).fetchone()
            return json.loads(r["data"]) | {"id": r["id"]} if r else None

    def insert(self, entity: str, payload: dict) -> dict | None:
        with self.lock:
            if not ENTITY_RE.match(entity) or not self._exists(entity):
                return None
            cur = self.conn.execute(f"INSERT INTO {entity} (data) VALUES (?)",
                                    (json.dumps(payload, ensure_ascii=False),))
            self.conn.commit()
            return payload | {"id": cur.lastrowid}

    def _exists(self, entity: str) -> bool:
        return self.conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                                 (entity,)).fetchone() is not None


def make_handler(static_root: Path, store: Store):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):  # quiet
            pass

        def _send(self, code: int, body: bytes, ctype: str):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code: int, obj):
            self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                       "application/json; charset=utf-8")

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/api/health":
                return self._json(200, {"ok": True, "tables": store.counts()})
            m = re.match(r"^/api/([a-z0-9_]+)(?:/(\d+))?$", path)
            if m:
                entity, rid = m.group(1), m.group(2)
                if rid:
                    row = store.get_row(entity, int(rid))
                    return self._json(200, row) if row is not None else self._json(404, {"error": "not found"})
                rows = store.list_rows(entity)
                return self._json(200, rows) if rows is not None else self._json(404, {"error": "unknown entity"})
            # static file — resolve directories ("/", "/data") to index.html
            target = (static_root / path.lstrip("/")).resolve()
            if target.is_dir():
                target = target / "index.html"
            if static_root.resolve() in target.parents and target.is_file():
                ctype = MIME.get(target.suffix.lower(), "application/octet-stream")
                return self._send(200, target.read_bytes(), ctype)
            if (static_root / "index.html").exists() and "." not in path.rsplit("/", 1)[-1]:
                # clean-URL fallback: /guides -> guides.html if present
                cand = static_root / f"{path.strip('/')}.html"
                if cand.is_file():
                    return self._send(200, cand.read_bytes(), MIME[".html"])
                return self._send(200, (static_root / "index.html").read_bytes(), MIME[".html"])
            return self._json(404, {"error": "not found"})

        def do_POST(self):
            m = re.match(r"^/api/([a-z0-9_]+)/?$", urlparse(self.path).path)
            if not m:
                return self._json(404, {"error": "not found"})
            length = int(self.headers.get("Content-Length") or 0)
            if length > 1_000_000:
                return self._json(413, {"error": "payload too large"})
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError
            except Exception:
                return self._json(400, {"error": "body must be a JSON object"})
            created = store.insert(m.group(1), payload)
            return self._json(201, created) if created else self._json(404, {"error": "unknown entity"})

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--static", default=".", help="folder with index.html")
    ap.add_argument("--db", default="data/app.db")
    ap.add_argument("--seed", default="data/seed.json")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--reseed", action="store_true", help="rebuild tables from seed")
    args = ap.parse_args()

    static_root = Path(args.static).resolve()
    if not (static_root / "index.html").exists():
        raise SystemExit(f"no index.html under {static_root}")
    store = Store(Path(args.db), Path(args.seed), args.reseed)
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(static_root, store))
    print(f"serving {static_root} on http://127.0.0.1:{args.port}  (db {args.db})")
    srv.serve_forever()


if __name__ == "__main__":
    main()
