#!/usr/bin/env node
// 共用文件改造锚点检查：同步之后，本仓在「与上游共用文件」里加的那几行还在不在。
//
// 背景：`git merge` 解「本仓加了一两行 + 上游把整段重写」时会**静默**丢掉本仓那几行，
// 不报冲突也不留痕迹。S-375 就是这么丢了 S-372 的卸载删数据。锚点清单在
// `scripts/lib/sync-anchors.mjs`，那里写了为什么选「行锚点」而不是 merge=ours 或补丁重放。
//
// 用法：
//   node scripts/check-sync-anchors.mjs          # 在 sync:upstream 门禁里跑
//   node scripts/check-sync-anchors.mjs --list   # 只列锚点，不检查
//
// 退出码：0 全在；1 有缺失（缺失项逐条打印，带行号与原因）。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ANCHORS } from './lib/sync-anchors.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)

if (argv.includes('--list')) {
  for (const a of ANCHORS) console.log(`${a.file}\n  ${a.anchor}\n  ← ${a.why}`)
  process.exit(0)
}

const missing = []
const fileMissing = new Set()

for (const a of ANCHORS) {
  const abs = resolve(ROOT, a.file)
  if (!existsSync(abs)) {
    fileMissing.add(a.file)
    missing.push({ ...a, reason: '文件不存在' })
    continue
  }
  const text = readFileSync(abs, 'utf8')
  if (!text.includes(a.anchor)) {
    missing.push({ ...a, reason: '锚点行不在文件里' })
  }
}

if (fileMissing.size > 0) {
  console.error(`[anchors] ✗ ${fileMissing.size} 个文件整个不见了：`)
  for (const f of fileMissing) console.error(`  ! ${f}`)
  console.error('  这些是共用文件，不该消失。上游删了它们，或者同步把路径弄错了。\n')
}

if (missing.length > 0) {
  const shown = missing.filter((m) => m.reason === '锚点行不在文件里')
  console.error(
    `[anchors] ✗ ${missing.length}/${ANCHORS.length} 条改造锚点缺失 —— 本仓这笔改造被同步吃掉了：`
  )
  for (const m of shown) {
    console.error(`\n  ${m.file}`)
    console.error(`    缺：${m.anchor}`)
    console.error(`    为什么重要：${m.why}`)
  }
  console.error('\n怎么办：')
  console.error('  1. 把这几行按原意加回去（别照抄旧代码，按上游重构后的新结构重写）')
  console.error('  2. 重跑本检查确认')
  console.error('  3. 若上游确实已经原生解决（不再需要本仓这笔改造），删掉对应锚点条目并说明原因')
  process.exit(1)
}

console.log(`[anchors] ✓ ${ANCHORS.length} 条改造锚点都在（${new Set(ANCHORS.map((a) => a.file)).size} 个共用文件）`)
