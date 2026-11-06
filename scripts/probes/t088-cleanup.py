import sqlite3
import sys

db = sys.argv[1]
conn = sqlite3.connect(db)
cur = conn.cursor()

cur.execute("DELETE FROM session_follow_ups WHERE id LIKE 't088-%'")
conn.commit()

print("=== 清理后残留 ===")
rows = list(cur.execute("SELECT id, status FROM session_follow_ups"))
if not rows:
    print("  (空)")
for row in rows:
    print(" ", row)
conn.close()
