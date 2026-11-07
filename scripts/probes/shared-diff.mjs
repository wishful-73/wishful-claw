// 比对主仓与本仓的共享部分（renderer / runtime），列出主仓有改动而本仓没有的文件
// 用法: node shared-diff.mjs [--renderer|--runtime]
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const MAIN = 'D:/claw/wishful-claw'
const WORK = 'D:/claw/wishful-work'

const targets = process.argv.includes('--runtime')
  ? ['src/runtime']
  : ['src/renderer/src']

function gitFiles(root, dir) {
  const out = execFileSync('git', ['ls-files', dir], { cwd: root, encoding: 'utf8' })
  return out.split(/\r?\n/).filter(Boolean)
}

const hash = (root, rel) => {
  const p = `${root}/${rel}`
  if (!existsSync(p)) return null
  return createHash('sha1').update(readFileSync(p)).digest('hex').slice(0, 12)
}

for (const dir of targets) {
  const mainFiles = new Set(gitFiles(MAIN, dir))
  const workFiles = new Set(gitFiles(WORK, dir))

  const onlyMain = [...mainFiles].filter((f) => !workFiles.has(f))
  const onlyWork = [...workFiles].filter((f) => !mainFiles.has(f))
  const both = [...mainFiles].filter((f) => workFiles.has(f))
  const differ = both.filter((f) => hash(MAIN, f) !== hash(WORK, f))

  console.log(`\n===== ${dir} =====`)
  console.log(`主仓 ${mainFiles.size} 文件 / 本仓 ${workFiles.size} 文件`)
  console.log(`仅主仓有 ${onlyMain.length}｜仅本仓有 ${onlyWork.length}｜内容不同 ${differ.length}`)

  if (differ.length) {
    console.log(`\n-- 内容不同（本仓可能落后）前 40 条 --`)
    differ.slice(0, 40).forEach((f) => console.log(`   ${f}`))
  }
  if (onlyMain.length) {
    console.log(`\n-- 仅主仓有，前 30 条 --`)
    onlyMain.slice(0, 30).forEach((f) => console.log(`   ${f}`))
  }
}
