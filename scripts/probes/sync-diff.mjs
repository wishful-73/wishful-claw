// 比对本仓 vs 主仓：主仓已修 bug 涉及的标记文件，在本仓是什么状态
// 用法: node sync-diff.mjs
import { existsSync, readFileSync } from 'node:fs'

const MAIN = 'D:/claw/wishful-claw'
const WORK = 'D:/claw/wishful-work'

// 主仓 S-340~S-350 修复后应当呈现的状态
const checks = [
  // [说明, 相对路径, 期望(主仓), 判据]
  ['S-340 死文件应已删', 'src/renderer/src/lib/agent/team-native-control.ts', 'absent'],
  ['S-341 ProjectTerminalDock 空壳应已删', 'src/renderer/src/components/terminal/ProjectTerminalDock.tsx', 'absent'],
  ['S-339 大小写重名应只留一个', 'src/renderer/src/components/ErrorBoundary.tsx', 'absent'],
  ['S-345 isBrowserToolName 应为 Set 实现', 'src/renderer/src/lib/agent/browser-tool-names.ts', 'content:new Set'],
  ['S-342 selectSessionScopedAgentState 应非空实现', 'src/renderer/src/lib/agent/session-scoped-agent-state.ts', 'content:resetSessionScopedAgentStateCache'],
  ['S-350 假参数 _options 应已删', 'src/renderer/src/lib/agent/session-scoped-agent-state.ts', 'absentContent:_options'],
  ['S-346 resolveImageGenerateRetry 应已删', 'src/renderer/src/lib/agent/image-generate-retry.ts', 'absent'],
]

function state(root, rel, kind) {
  const p = `${root}/${rel}`
  if (kind === 'absent') return existsSync(p) ? 'EXISTS' : 'absent'
  if (kind.startsWith('content:')) {
    if (!existsSync(p)) return 'MISSING_FILE'
    return readFileSync(p, 'utf8').includes(kind.slice(8)) ? 'HAS' : 'NONE'
  }
  if (kind.startsWith('absentContent:')) {
    if (!existsSync(p)) return 'MISSING_FILE'
    return readFileSync(p, 'utf8').includes(kind.slice(14)) ? 'STILL_THERE' : 'gone'
  }
  return '?'
}

console.log('检查项'.padEnd(46) + '主仓'.padEnd(14) + '本仓')
console.log('-'.repeat(80))
for (const [desc, rel, kind] of checks) {
  const m = state(MAIN, rel, kind)
  const w = state(WORK, rel, kind)
  const flag = m === w ? '  ' : ' *'
  console.log(`${flag}${desc.padEnd(44)}${m.padEnd(14)}${w}`)
}
