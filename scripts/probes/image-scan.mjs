import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"
// 默认读 dev 库；别写死用户名，换机器就废
const dbPath =
  process.argv[2] || join(process.env.USERPROFILE || '', '.wishful-claw-tauri-dev', 'index.db')
const db = new DatabaseSync(dbPath, { readOnly: true })
const rows = db.prepare(`
  SELECT session_id, COUNT(*) n, SUM(length(content)) bytes,
         SUM(CASE WHEN content LIKE '%image%' OR content LIKE '%base64%' THEN 1 ELSE 0 END) imgish
  FROM messages GROUP BY session_id ORDER BY bytes DESC LIMIT 12
`).all()
for (const r of rows) console.log(`${String(r.session_id).slice(0,8)}  msgs=${String(r.n).padStart(4)}  ${(r.bytes/1024).toFixed(0).padStart(7)} KB  imgish=${r.imgish}`)
