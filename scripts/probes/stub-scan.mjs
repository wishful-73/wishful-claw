// 扫「接口在 / 调用方在 / 实现是空的」这类缺陷（S-342/S-345/S-346 同族）
// 判据：函数体只有 return false / return null / return {} / return undefined / TODO
// 用法: node stub-scan.mjs
import { execFileSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'

const WORK = 'D:/claw/wishful-work'
const MAIN = 'D:/claw/wishful-claw'

const files = execFileSync('git', ['ls-files', 'src/renderer/src'], { cwd: WORK, encoding: 'utf8' })
  .split('\n').filter((f) => /\.(ts|tsx)$/.test(f))

// 匹配 "函数名(...) [:{]  换行? return <常量>  }" 这种极短实现
const STUB_RE = /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)[^{]*\{\s*(?:\/\/[^\n]*\n\s*)*return\s*(false|true|null|undefined|\{\}|\[\]|''|"")\s*;?\s*\}/g

const found = []
for (const rel of files) {
  const src = readFileSync(`${WORK}/${rel}`, 'utf8')
  for (const m of src.matchAll(STUB_RE)) {
    const name = m[1]
    const ret = m[3]
    // 排除合法用法：谓词函数返回 false 是正常的（如 isXxx 有真实逻辑时不在此列，
    // 但恒 false 且无其他语句就是桩）
    found.push({ rel, name, ret, line: src.slice(0, m.index).split('\n').length })
  }
}

console.log(`本仓 renderer 中「一行返回常量」的函数：${found.length} 个\n`)

// 逐个核：主仓同名文件里，这个函数是否还是这个写法
let stillStub = 0
for (const f of found) {
  const mPath = `${MAIN}/${f.rel}`
  let mainState = '文件不存在'
  if (existsSync(mPath)) {
    const mSrc = readFileSync(mPath, 'utf8')
    const re = new RegExp(`function\\s+${f.name}\\s*\\(`)
    mainState = re.test(mSrc) ? '主仓也有同名函数' : '主仓已无此函数'
  }
  if (mainState === '主仓已无此函数') {
    stillStub++
    console.log(`★ ${f.rel}:${f.line}  ${f.name}() => ${f.ret}   [${mainState}]`)
  }
}

console.log(`\n其中主仓已删除、本仓仍存的一行桩：${stillStub} 个`)

console.log('\n=== 全部候选（人工核）===')
for (const f of found.slice(0, 40)) {
  console.log(`   ${f.rel}:${f.line}  ${f.name}() => ${f.ret}`)
}
