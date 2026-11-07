// 只读探查 index.db：找 provider / key 存在哪张表、哪一行。
//
// 用法: node scripts/probes/db-tables.mjs [dbPath] [keyword]
//   不带参数默认查 tauri-dev 库，keyword 默认 provider。
//
// 为什么用 node:sqlite 而不是 dbprobe：
// Node 24 自带 SQLite（experimental 但稳定可用），只读查询不用编译 C#。
// 警告会打到 stderr，忽略即可。
//
// 安全：Mode=ReadOnly，绝不写兄弟的库。

import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import os from 'node:os'

const dbPath =
  process.argv[2] ||
  path.join(os.homedir(), '.wishful-claw-tauri-dev', 'index.db')
const keyword = (process.argv[3] || 'provider').toLowerCase()

const db = new DatabaseSync(dbPath, { readOnly: true })

const tables = db
  .prepare(`SELECT name, type FROM sqlite_master WHERE type IN ('table','view') ORDER BY name`)
  .all()

console.log(`db: ${dbPath}`)
console.log(`表/视图: ${tables.length}\n`)

const hits = []
for (const { name, type } of tables) {
  if (name.startsWith('sqlite_')) continue
  let cols = []
  try {
    cols = db.prepare(`PRAGMA table_info("${name}")`).all()
  } catch {
    continue
  }
  let count = 0
  try {
    count = db.prepare(`SELECT COUNT(*) c FROM "${name}"`).get().c
  } catch {}
  const colNames = cols.map((c) => c.name)
  const matched =
    name.toLowerCase().includes(keyword) ||
    colNames.some((c) => c.toLowerCase().includes(keyword))
  if (matched) hits.push({ name, type, count, cols: colNames })
  console.log(
    `  ${matched ? '★' : ' '} ${name.padEnd(34)} ${String(type).padEnd(5)} rows=${String(count).padStart(7)}  cols=[${colNames.join(', ')}]`
  )
}

console.log(`\n=== 命中 "${keyword}" 的表 ===`)
if (!hits.length) {
  console.log('  没有表名或列名包含该关键字。')
} else {
  for (const h of hits) {
    console.log(`\n### ${h.name}  (rows=${h.count})`)
    const rows = db.prepare(`SELECT * FROM "${h.name}" LIMIT 5`).all()
    for (const row of rows) {
      const shown = Object.fromEntries(
        Object.entries(row).map(([k, v]) => {
          if (v === null) return [k, null]
          if (typeof v === 'string' && v.length > 90) return [k, `<${v.length} chars> ${v.slice(0, 60)}…`]
          return [k, v]
        })
      )
      console.log('  ' + JSON.stringify(shown))
    }
  }
}

db.close()
