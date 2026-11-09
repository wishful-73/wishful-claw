// 核对 docs 下所有 markdown 相对链接是否指向存在的文件。
//
// 用途：文档搬目录、批量改路径之后必须跑一次 —— 死链不会让任何测试变红，
// 只有人点进去才发现。
//
// 用法：node scripts/probes/check-doc-links.mjs
// 退出码：有断链时 1，全通过 0
//
// 两个已知误报（一直在，不是回归）：
//   1. `docs/PROGRESS.md` 里的 `./[通道]`、`docs/tauri-ipc-coverage.md` 里的
//      `./[通道形状]` —— 正文用 `[[通道](x)]` 这种嵌套方括号写法，正则只认出内层，
//      截出来的 target 是 `[通道]`。**是正则的锅，不是文档的锅**。
//   2. 归档区 `iter-v2-36` 里指向 `iter-v2-34` 的一批死链 —— 主仓当年就这样，
//      归档后仍原样保留（归档区不维护，见 docs/archive/README.md）。
//
// 判据：断链条数不增加即通过。当前基线 23 条。
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const SKIP = /[\\/](node_modules|target|dist|\.git|dist-renderer|out)[\\/]/

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (SKIP.test(p)) continue
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.md')) out.push(p)
  }
  return out
}

let checked = 0
const broken = []

for (const file of walk(path.join(root, 'docs'))) {
  const text = fs.readFileSync(file, 'utf8')
  // [label](target)  排除 http / #anchor / 尖括号形式
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = m[1]
    if (/^(https?:|mailto:|#|[a-z]+:)/i.test(target)) continue
    const clean = target.split('#')[0]
    if (!clean) continue
    const abs = path.resolve(path.dirname(file), decodeURI(clean))
    checked++
    if (!fs.existsSync(abs)) {
      broken.push(`${path.relative(root, file).replace(/\\/g, '/')}  ->  ${target}`)
    }
  }
}

console.log(`检查相对链接 ${checked} 条`)
if (broken.length) {
  console.log(`\n断开 ${broken.length} 条：`)
  for (const b of broken) console.log('  ' + b)
  process.exitCode = 1
} else {
  console.log('全部有效')
}
