// 批量核对：主仓 11-04 15:15(v3-iter-6)→11-06 21:16 的提交，其关键符号在本仓是否存在
// 用法: node commit-audit.mjs
import { execFileSync } from 'node:child_process'

const WORK = 'D:/claw/wishful-work'
const MAIN = 'D:/claw/wishful-claw'

// [主仓提交, 需求号, 说明, 判据符号, 用户可见?]
const CASES = [
  ['032298b7', 'S-305', '插件卡片渲染通道（解析总闸）', '__wishfulClawExtensionResult'],
  ['1895a83a', 'S-309§4.3', '执行中实时耗时 + 停止按钮三态', 'useLiveElapsed'],
  ['ae7c9b8a', 'S-313a', '新建项目落工作流规范，提示只留指针', 'workflowPointer'],
  ['1ab9984b', 'S-313b/314', '热记忆从前缀挪到指针', 'memoryFullInjection'],
  ['13154237', 'S-315', '工具 run 折叠判据 sealed', 'sealed'],
  ['a478ffd6', 'S-316', '内置服务商请求头搬进 requestOverrides', 'requestOverrides'],
  ['2364a78b', 'S-317', '请求头默认纯文字两态', 'RequestHeadersEditor'],
  ['5f3a927a', 'S-319', '空白 thinking 不打断工具链', 'sealedToolRun'],
  ['b24517e6', 'S-318', '会话绑服务商被移除时回落全局', 'resolveProviderForSession'],
  ['e5e3dfa3', 'S-318', '公开面移除订阅额度 OAuth 三家', 'subscriptionOauth'],
]

const has = (root, sym, dirs) => {
  try {
    const out = execFileSync('git', ['grep', '-l', '--fixed-strings', sym, '--', ...dirs],
      { cwd: root, encoding: 'utf8' })
    return out.split('\n').filter(Boolean)
  } catch {
    return []
  }
}

console.log('主仓提交 → 关键符号在本仓的存在情况\n')
for (const [sha, s, desc, sym] of CASES) {
  const dirs = ['src/renderer/src', 'src/shared', 'src/runtime']
  const m = has(MAIN, sym, dirs)
  const w = has(WORK, sym, dirs)
  const verdict = w.length === 0 && m.length > 0 ? '❌ 本仓缺' : w.length > 0 ? '✅ 有' : '➖ 两仓都无'
  console.log(`${verdict.padEnd(10)} ${s.padEnd(10)} ${desc}`)
  console.log(`           符号 ${sym}: 主仓 ${m.length} 文件 / 本仓 ${w.length} 文件`)
  if (w.length && verdict === '✅ 有') console.log(`           本仓首个: ${w[0]}`)
  console.log()
}
