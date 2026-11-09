// 精确比对：主仓 s-350 修复涉及的具体文件/内容，在本仓是否已同步
// 用法: node sync-check.mjs
import { existsSync, readFileSync } from 'node:fs'

const MAIN = 'D:/claw/wishful-claw'
const WORK = 'D:/claw/wishful-work'

const cases = [
  {
    s: 'S-350',
    desc: 'selectSessionScopedAgentState 删假参数 _options',
    rel: 'src/renderer/src/lib/agent/session-scoped-agent-state.ts',
    test: (src) => (src.includes('_options') ? 'STILL_HAS _options' : 'cleaned'),
  },
  {
    s: 'S-350',
    desc: '缓存契约测试文件存在',
    rel: 'tests/session-scoped-agent-state.test.ts',
    test: (src) => (src.length > 500 ? 'present' : 'tiny'),
  },
  {
    s: 'S-348',
    desc: 'BrowserSetDevice buildSummary 不再 `return name`',
    rel: 'src/renderer/src/lib/agent/browser-tool-names.ts',
    test: (src) => (src.includes('return name') ? 'STILL return name' : 'cleaned'),
  },
  {
    s: 'S-295',
    desc: 'Electron→Avalonia 评估文档',
    rel: 'docs/archive/main-repo/plans/iter-v3-1/',
    isDir: true,
  },
]

const read = (root, rel) => {
  const p = `${root}/${rel}`
  if (!existsSync(p)) return null
  return readFileSync(p, 'utf8')
}

for (const c of cases) {
  if (c.isDir) {
    const m = existsSync(`${MAIN}/${c.rel}`)
    const w = existsSync(`${WORK}/${c.rel}`)
    console.log(`${c.s}  ${c.desc}: 主仓=${m ? '有' : '无'} 本仓=${w ? '有' : '无'}`)
    continue
  }
  const mSrc = read(MAIN, c.rel)
  const wSrc = read(WORK, c.rel)
  console.log(`${c.s}  ${c.desc}`)
  console.log(`     主仓: ${mSrc === null ? '文件不存在' : c.test(mSrc)}`)
  console.log(`     本仓: ${wSrc === null ? '文件不存在' : c.test(wSrc)}`)
}
