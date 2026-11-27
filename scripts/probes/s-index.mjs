// 扫描主仓 docs 下的 S-* 需求，抽标题 / 状态 / 性质，输出 TSV
// 用法: node s-index.mjs [主仓路径]
import { readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2] || 'D:/claw/wishful-claw/docs'

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/^S-\d+\.md$/.test(name)) out.push(p)
  }
  return out
}

const files = walk(root)
const rows = []
for (const p of files) {
  const text = readFileSync(p, 'utf8')
  const lines = text.split(/\r?\n/).slice(0, 30)
  const title = (lines.find((l) => /^#\s*S-/.test(l)) || '').replace(/^#\s*/, '').trim()
  const statusLine = lines.find((l) => /状态/.test(l)) || ''
  const natureLine = lines.find((l) => /性质/.test(l)) || ''
  const norm = (s) => s.replace(/\*\*/g, '').replace(/\s+/g, ' ').replace(/^>\s*/, '').trim()
  rows.push({
    id: (p.match(/S-(\d+)\.md$/) || [])[1],
    file: p.replace(/\\/g, '/').replace(root + '/', ''),
    title,
    status: norm(statusLine).slice(0, 120),
    nature: norm(natureLine).slice(0, 160),
  })
}

rows.sort((a, b) => Number(a.id) - Number(b.id))
const tsv = rows.map((r) => [r.id, r.file, r.title, r.status, r.nature].join('\t')).join('\n')
writeFileSync(join(import.meta.dirname, 's-index.tsv'), tsv, 'utf8')
console.log(`共 ${rows.length} 条 -> s-index.tsv`)
