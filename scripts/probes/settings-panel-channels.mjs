/*
 * 设置页全面板通道盘点：按「面板文件」而非「字段名」归集，避免 ssh 那次的方法论错误。
 * 只做静态归集 + 可选运行时探测，不写任何数据。
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = 'src/renderer/src'
const SETTINGS = path.join(ROOT, 'components/settings')

// 通道常量表
const channelsSrc = fs.readFileSync(path.join(ROOT, 'lib/ipc/channels.ts'), 'utf8')
const CH = {}
for (const m of channelsSrc.matchAll(/^\s*([A-Z0-9_]+):\s*'([^']+)'/gm)) CH[m[1]] = m[2]

const files = fs.readdirSync(SETTINGS).filter((f) => f.endsWith('.tsx'))
const rows = []
for (const f of files) {
  const src = fs.readFileSync(path.join(SETTINGS, f), 'utf8')
  const chans = new Set()
  // IPC.XXX
  for (const m of src.matchAll(/IPC\.([A-Z0-9_]+)/g)) if (CH[m[1]]) chans.add(CH[m[1]])
  // 字面量 invoke('x:y')
  for (const m of src.matchAll(/(?:invoke|workerRequest)\(\s*'([a-z][\w:-]+)'/g)) chans.add(m[1])
  if (chans.size) rows.push({ file: f, chans: [...chans].sort() })
}

// 也扫 stores（面板数据多半在 store 里）
const storesDir = path.join(ROOT, 'stores')
const storeRows = []
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (/\.tsx?$/.test(e.name)) storeRows.push(p)
  }
}
walk(storesDir)

const storeChans = new Map()
for (const p of storeRows) {
  const src = fs.readFileSync(p, 'utf8')
  const chans = new Set()
  for (const m of src.matchAll(/IPC\.([A-Z0-9_]+)/g)) if (CH[m[1]]) chans.add(CH[m[1]])
  for (const m of src.matchAll(/(?:invoke|workerRequest)\(\s*'([a-z][\w:-]+)'/g)) chans.add(m[1])
  if (chans.size) storeChans.set(path.relative(ROOT, p).replace(/\\/g, '/'), [...chans].sort())
}

const all = new Set()
for (const r of rows) r.chans.forEach((c) => all.add(c))
for (const v of storeChans.values()) v.forEach((c) => all.add(c))

console.log(`== 设置页面板（${rows.length} 个有通道调用）==`)
for (const r of rows.sort((a, b) => b.chans.length - a.chans.length)) {
  console.log(`\n${r.file}  (${r.chans.length})`)
  r.chans.forEach((c) => console.log(`    ${c}`))
}

console.log(`\n\n== stores（${storeChans.size} 个文件有通道调用）==`)
for (const [f, cs] of [...storeChans.entries()].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`${f}  (${cs.length})  ${cs.slice(0, 8).join(', ')}${cs.length > 8 ? ' …' : ''}`)
}

console.log(`\n\n== 设置页 + stores 涉及的通道总数：${all.size} ==`)
if (process.argv.includes('--json')) {
  const out = '.wishful-claw/tmp/settings-channels.json'
  fs.writeFileSync(out, JSON.stringify({ panels: rows, stores: Object.fromEntries(storeChans), all: [...all].sort() }, null, 2), 'utf8')
  console.log(`明细 → ${out}`)
}
