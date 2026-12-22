"""Read-only: role, content length, id tail and turn status of a chat's last stored rows (no content).

Usage: python -I chatrows.py <homeDotNexus> <chatId> [count]
"""

import glob
import sqlite3
import sys

home, chat_id = sys.argv[1], sys.argv[2]
count = int(sys.argv[3]) if len(sys.argv) > 3 else 4
dbs = [f for f in glob.glob(home + r"\**\*.db", recursive=True) if "chat" in f.lower()]
for db in dbs:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    tables = {
        r[0] for r in con.execute("select name from sqlite_master where type='table'")
    }
    if "chat_chat_messages" not in tables:
        continue
    cols = {r[1] for r in con.execute("pragma table_info(chat_chat_messages)")}
    status = "turn_state" if "turn_state" in cols else "NULL"
    rows = con.execute(
        f"select role, length(content), substr(id, -14), {status} from chat_chat_messages where chat_id = ? order by created_at desc limit ?",
        (chat_id, count),
    ).fetchall()
    print(
        db.split("\\")[-1],
        [(r[0], r[1], r[2], (r[3] or "")[:80]) for r in reversed(rows)],
    )
