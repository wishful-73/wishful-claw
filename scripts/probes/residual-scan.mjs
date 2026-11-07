// 找「主仓已修 / 本仓仍有」的真实缺陷：在主仓已修过的文件里，扫本仓独有的残留
// 用法: node residual-scan.mjs
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const MAIN = 'D:/claw/wishful-claw'
const WORK = 'D:/claw/wishful-work'

// 主仓 11-04 15:08 之后所有提交改动过的 源码文件
const log = execFileSync('git', ['log', '--since=2026-11-04 15:08', '--name-only', '--format=@@%h@@'],
  { cwd: MAIN, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

const blocks = log.split('@@').filter((b) => b.trim())
const perCommit = []
for (let i = 0; i < blocks.length; i += 2) {
  const short = blocks[i].trim()
  const files = (blocks[i + 1] || '').split('\n').filter((f) => f.trim())
  if (short) perCommit.push({ short, files })
}

// 收集主仓改过的 renderer + runtime 源码
const touched = new Set()
for (const c of perCommit) {
  for (const f of c.files) {
    if (/^src\/(renderer|runtime)\/.*\.(ts|tsx|cs)$/.test(f)) touched.add(f)
  }
}
console.log(`主仓 11-04 15:08 之后改过的共享源码文件：${touched.size} 个\n`)

// 对每个文件，看本仓是否存在同名文件但内容不同
const base = (p) => p.split('/').pop()
const workIndex = new Map()
const allWork = execFileSync('git', ['ls-files', 'src/renderer', 'src/runtime'], { cwd: WORK, encoding: 'utf8' })
  .split('\n').filter(Boolean)
for (const f of allWork) {
  const b = base(f)
  if (!workIndex.has(b)) workIndex.set(b, [])
  workIndex.get(b).push(f)
}

const diffs = []
for (const f of touched) {
  const cands = workIndex.get(base(f))
  if (!cands) continue
  const wRel = cands[0]
  const mPath = `${MAIN}/${f}`
  const wPath = `${WORK}/${wRel}`
  if (!existsSync(mPath) || !existsSync(wPath)) continue
  const mSrc = readFileSync(mPath, 'utf8')
  const wSrc = readFileSync(wPath, 'utf8')
  if (mSrc !== wSrc) diffs.push({ main: f, work: wRel, mSrc, wSrc })
}

console.log(`其中本仓内容不同的：${diffs.length} 个\n`)
console.log('=== 差异摘要（只看主仓独有的非空行在本仓缺失的情况）===\n')

let shown = 0
for (const d of diffs) {
  const mOnly = d.mSrc.split('\n').filter((l) => l.trim().length > 30 && !d.wSrc.includes(l.trim()))
  const wOnly = d.wSrc.split('\n').filter((l) => l.trim().length > 30 && !d.mSrc.includes(l.trim()))
  if (mOnly.length === 0 && wOnly.length === 0) continue
  console.log(`${d.work}`)
  console.log(`   主仓独有 ${mOnly.length} 行｜本仓独有 ${wOnly.length} 行`)
  if (mOnly.length && shown < 40) {
    console.log(`   主仓独有示例: ${mOnly[0].trim().slice(0, 100)}`)
  }
  shown++
  if (shown > 60) { console.log('\n…（截断）'); break }
}
