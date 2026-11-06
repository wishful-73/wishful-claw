import sqlite3
import sys
import time

db = sys.argv[1]
conn = sqlite3.connect(db)
cur = conn.cursor()

rows = list(cur.execute("select id from sessions limit 2"))
if len(rows) < 2:
    print("不足两个 session")
    sys.exit(1)
source, target = rows[0][0], rows[1][0]

now = int(time.time() * 1000)
fid = "t088-restart-probe"
# 模拟「应用关着的时候到点了」：follow_up_at 已经是过去时，status 仍是 waiting。
cur.execute(
    "INSERT OR REPLACE INTO session_follow_ups "
    "(id, todo_id, source_session_id, target_session_id, follow_up_at, status, "
    " query_instruction, attempt_count, notification_key, created_at, updated_at) "
    "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    (fid, "t088-todo3", source, target, now - 120_000, "waiting",
     "T-088 restart probe (due while app was closed)", 0, fid, now, now),
)
conn.commit()

print("=== 插入后 ===")
for row in cur.execute(
    "select id, status, attempt_count from session_follow_ups order by id"
):
    print(" ", row)
conn.close()
