// 只读查 dev 库：消息最多的前 5 个会话
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'

const db = new DatabaseSync(path.join(os.homedir(), '.wishful-claw-tauri-dev', 'index.db'))
const rows = db
  .prepare(
    `SELECT s.id, s.title, s.message_count, COUNT(m.id) AS actual
     FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
     GROUP BY s.id ORDER BY actual DESC LIMIT 5`
  )
  .all()
console.log('消息最多的前 5 个会话:')
for (const r of rows) {
  console.log(`  ${r.id}  msgs=${r.actual} (denorm=${r.message_count})  ${(r.title || '').slice(0, 50)}`)
}
db.close()
