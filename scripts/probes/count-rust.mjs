import fs from 'node:fs'

const src = fs.readFileSync('src/tauri/src/bridge.rs', 'utf8')
const start = src.indexOf('const THIN_FORWARDERS')
const end = src.indexOf('];', start)
const tbl = src.slice(start, end)
const rows = (tbl.match(/^\s*\("/gm) || []).length

const mi = src.indexOf('match channel {')
const after = src.slice(mi)
const lit = (after.match(/^\s*"[a-z][^"]*"\s*(=>|\|)/gm) || []).length

console.log('THIN_FORWARDERS 条数 =', rows)
console.log('match channel 内字面量分支 =', lit)
console.log('bridge.rs 行 =', src.split('\n').length)

const w = fs.readFileSync('src/tauri/src/worker.rs', 'utf8')
console.log('worker.rs 行 =', w.split('\n').length)

// 各 rs 文件的 #[test] 计数汇总
let total = 0
const files = fs.readdirSync('src/tauri/src', { recursive: true }).filter((f) => f.endsWith('.rs'))
for (const f of files) {
  const t = fs.readFileSync(`src/tauri/src/${f}`, 'utf8')
  const n = (t.match(/#\[test\]|#\[tokio::test\]/g) || []).length
  total += n
}
console.log('cargo 测试函数总数 =', total)
