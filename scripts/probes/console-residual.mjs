// 扫描：主仓已清掉、本仓仍残留的裸 console.log / console.debug
// 范围：主仓 S-332、S-344 覆盖的 renderer + 壳侧 TS
// 用法: node console-residual.mjs
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const MAIN = 'D:/claw/wishful-claw'
const WORK = 'D:/claw/wishful-work'

// 本仓所有 renderer TS/TSX
const files = execFileSync('git', ['ls-files', 'src/renderer/src'], { cwd: WORK, encoding: 'utf8' })
  .split('\n').filter((f) => /\.(ts|tsx)$/.test(f))

// 允许清单：logger 出口本身、i18n、测试
const SKIP = [
  /\/lib\/log(ger)?\.ts$/,
  /\.test\.(ts|tsx)$/,
  /\/lib\/ipc\/(agent-bridge|agent-bridge-streaming)\.ts$/, // 桥自身的降级输出
]

let total = 0
const rows = []
for (const rel of files) {
  if (SKIP.some((re) => re.test(rel))) continue
  const wSrc = readFileSync(`${WORK}/${rel}`, 'utf8')
  const wHits = [...wSrc.matchAll(/console\.(log|debug)\(/g)].map((m) =>
    wSrc.slice(0, m.index).split('\n').length)
  if (wHits.length === 0) continue

  const mPath = `${MAIN}/${rel}`
  const mHits = existsSync(mPath)
    ? [...readFileSync(mPath, 'utf8').matchAll(/console\.(log|debug)\(/g)].length
    : -1

  // 只看主仓已经没有的（mHits < wHits），这才是落后
  if (mHits >= 0 && mHits >= wHits.length) continue

  total += wHits.length - Math.max(mHits, 0)
  rows.push({ rel, work: wHits.length, main: mHits, lines: wHits })
}

rows.sort((a, b) => (b.work - b.main) - (a.work - a.main))
console.log(`本仓相对主仓多出的裸 console.log/debug：${rows.length} 个文件，约 ${total} 处\n`)
for (const r of rows) {
  console.log(`${r.rel}`)
  console.log(`   本仓 ${r.work} 处 / 主仓 ${r.main < 0 ? '文件不存在' : r.main + ' 处'}  行号: ${r.lines.join(',')}`)
}
