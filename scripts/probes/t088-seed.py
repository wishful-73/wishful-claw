import sqlite3
import sys
import time

db = sys.argv[1]
conn = sqlite3.connect(db)
cur = conn.cursor()

print("=== 取两个真实 session id ===")
rows = list(cur.execute("select id from sessions limit 2"))
for (sid,) in rows:
    print(" ", sid)
if len(rows) < 2:
    print("  不足两个 session，无法构造 create 的前置条件")
    conn.close()
    sys.exit(1)

source = rows[0][0]
target = rows[1][0]

print("=== 取一个真实 task id（可选）===")
tasks = [r[0] for r in cur.execute("select id from tasks limit 1")]
print(" ", tasks[0] if tasks else "(无)")

now = int(time.time() * 1000)
fid = "t088-e2e-past"
cur.execute(
    "INSERT OR REPLACE INTO session_follow_ups "
    "(id, todo_id, source_session_id, target_session_id, follow_up_at, status, "
    " query_instruction, attempt_count, notification_key, created_at, updated_at) "
    "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    (fid, "t088-todo", source, target, now - 60_000, "waiting",
     "T-088 e2e probe (past)", 0, fid, now, now),
)

fid2 = "t088-e2e-future"
cur.execute(
    "INSERT OR REPLACE INTO session_follow_ups "
    "(id, todo_id, source_session_id, target_session_id, follow_up_at, status, "
    " query_instruction, attempt_count, notification_key, created_at, updated_at) "
    "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    (fid2, "t088-todo2", source, target, now + 3_600_000, "waiting",
     "T-088 e2e probe (future +1h)", 0, fid2, now, now),
)

conn.commit()
print("=== 插入后 ===")
for row in cur.execute(
    "select id, status, follow_up_at, attempt_count from session_follow_ups order by id"
):
    print(" ", row)
print("now =", now)
conn.close()
