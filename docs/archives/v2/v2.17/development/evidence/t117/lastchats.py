"""Read-only: id, update time and row count of the most recently updated chats (no content).

Usage: python -I lastchats.py <explorer.db> [count]
"""

import sqlite3
import sys

db, count = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 3
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
chats = [r[1] for r in con.execute("pragma table_info(chat_chats)")]
order = "updated_at" if "updated_at" in chats else "rowid"
for chat_id, updated in con.execute(
    f"select id, {order} from chat_chats order by {order} desc limit ?", (count,)
):
    rows = con.execute(
        "select role, length(content), turn_state is not null from chat_chat_messages where chat_id = ? order by created_at",
        (chat_id,),
    ).fetchall()
    print(chat_id, updated, len(rows), [(r[0][0], r[1], int(r[2])) for r in rows[-4:]])
