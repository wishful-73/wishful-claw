import fs from 'node:fs'
import path from 'node:path'

const root = 'src/tauri/src'
const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? walk(p) : [p]
  })

const files = walk(root).filter((f) => f.endsWith('.rs'))
let total = 0
const rows = []
for (const f of files) {
  const c = fs.readFileSync(f, 'utf8')
  const n = c.split('\n').length
  total += n
  rows.push([f.replace(/\\/g, '/').replace(root + '/', ''), n])
}

rows.sort((a, b) => b[1] - a[1])
console.log('Rust 文件数 =', files.length, ' 总行数 =', total)
console.log('--- 前 15 大 ---')
rows.slice(0, 15).forEach(([f, n]) => console.log(String(n).padStart(6), f))

// desktop 子树合计
const desktop = rows.filter(([f]) => f.startsWith('desktop/'))
console.log('desktop/ 合计 =', desktop.reduce((s, [, n]) => s + n, 0))
