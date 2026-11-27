import sqlite3
import sys

db = sys.argv[1]
conn = sqlite3.connect(db)
cur = conn.cursor()

print("=== 表 ===")
for (name,) in cur.execute(
    "select name from sqlite_master where type='table' and name like '%follow%'"
):
    print(" ", name)

print("=== session_follow_ups 列 ===")
try:
    for row in cur.execute("PRAGMA table_info(session_follow_ups)"):
        print(" ", row[1], row[2])
except Exception as exc:  # noqa: BLE001
    print("  读不到:", exc)

print("=== 现有行数 ===")
try:
    print(" ", cur.execute("select count(*) from session_follow_ups").fetchone()[0])
except Exception as exc:  # noqa: BLE001
    print("  读不到:", exc)

conn.close()
