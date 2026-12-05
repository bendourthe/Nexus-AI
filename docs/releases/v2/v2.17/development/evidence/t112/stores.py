"""Read-only snapshot of the installed app's stores in the isolated home: paths, sha256, sizes,
table row counts and memory rows per scope. Never prints row content or settings values.

Usage: python -I stores.py <homeDotNexus> [label]
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import sys
from datetime import datetime, timezone

root = sys.argv[1]
label = sys.argv[2] if len(sys.argv) > 2 else "snapshot"
stores = [
    "memory.db",
    "chat/explorer.db",
    "settings.sqlite",
    "sessions.json",
    "coding-traces.sqlite",
    "audit/audit.db",
]


def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


out = {
    "label": label,
    "takenAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    "root": root,
    "stores": {},
}
for rel in stores:
    path = os.path.join(root, rel)
    if not os.path.exists(path):
        out["stores"][rel] = {"exists": False}
        continue
    entry = {"exists": True, "bytes": os.path.getsize(path), "sha256": sha256(path)}
    # WAL-mode stores keep recent pages in the -wal file; record it too, or the
    # main-file hash of an unchecked-pointed store says nothing about its content.
    wal = path + "-wal"
    if os.path.exists(wal):
        entry["wal"] = {"bytes": os.path.getsize(wal), "sha256": sha256(wal)}
    if path.endswith((".db", ".sqlite")):
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        tables = [
            r[0]
            for r in con.execute(
                "select name from sqlite_master where type='table' and name not like '%_fts%' and name not like 'sqlite_%'"
            )
        ]
        entry["rows"] = {
            t: con.execute(f'select count(*) from "{t}"').fetchone()[0] for t in tables
        }
        for table in tables:
            cols = [r[1] for r in con.execute(f'pragma table_info("{table}")')]
            if "scope_id" in cols:
                entry.setdefault("rowsByScope", {})[table] = {
                    str(scope): count
                    for scope, count in con.execute(
                        f'select scope_id, count(*) from "{table}" group by scope_id'
                    )
                }
        if "app_settings_state" in tables:
            entry["settingsRevision"] = con.execute(
                "select revision from app_settings_state"
            ).fetchone()[0]
            entry["settingsKeys"] = [
                r[0] for r in con.execute("select key from app_settings order by key")
            ]
        con.close()
    out["stores"][rel] = entry
print(json.dumps(out, indent=1))
