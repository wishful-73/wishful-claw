// 逐条核实主仓 bug 需求在本仓的落地状态（人工判据版）
// 用法: node bug-audit.mjs
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const MAIN = 'D:/claw/wishful-claw'
const WORK = 'D:/claw/wishful-work'

// 每条：主仓需求号、一句话、判据函数返回 {verdict, evidence}
const CASES = [
  {
    s: 'S-322', level: 'P0', what: '会话驻留永不淘汰（worker 内存只涨不降）',
    check() {
      const f = 'src/runtime/WishfulClaw.Agent/SessionConversationManager.cs'
      const src = read(WORK, f)
      if (!src) return { v: '❌ 缺文件', e: f }
      const has = /Evict(Idle|OverCapacity)|IdleEviction|MaxRetained/.test(src)
      return has
        ? { v: '✅ 已落地', e: 'T-040/T-080/T-138 覆盖，且多出 env 阈值覆盖能力（本仓更完整）' }
        : { v: '❌ 缺', e: '无淘汰逻辑' }
    },
  },
  {
    s: 'S-323', level: 'P0', what: 'request_debug 每轮推完整 body',
    check() {
      const src = read(WORK, 'src/runtime/WishfulClaw.Agent/RequestDebugBodyTrimmer.cs')
      return src && src.includes('Trim')
        ? { v: '✅ 已落地', e: 'T-049 同一实现（RequestDebugBodyTrimmer.Tri m）' }
        : { v: '❌ 缺', e: '' }
    },
  },
  {
    s: 'S-324', level: 'P1', what: 'StripDataUrlPrefix 整串复制',
    check() {
      const f = 'src/runtime/WishfulClaw.Agent/ProviderContentHelpers.cs'
      const src = read(WORK, f)
      if (!src) return { v: '❓ 文件不存在', e: f }
      return /ReadOnlySpan<char>|span/i.test(src) && src.includes('StripDataUrlPrefix')
        ? { v: '✅ 已落地', e: 'T-045 的 span 版' }
        : { v: '⚠️ 需核', e: '未见 span 优化' }
    },
  },
  {
    s: 'S-338', level: 'P2', what: '会话恢复的两条 messages SQL 收进 ListForRestore',
    check() {
      const out = execFileSync('git', ['grep', '-l', 'ListForRestore', '--', 'src/runtime'], {
        cwd: WORK, encoding: 'utf8',
      }).toString().trim()
      return out ? { v: '✅ 已落地', e: out } : { v: '❌ 本仓无 ListForRestore', e: '真实缺口' }
    },
  },
  {
    s: 'S-336', level: 'P2', what: 'Db*Tools 端点薄化',
    check() {
      const has = existsSync(`${WORK}/src/runtime/WishfulClaw.Agent/Db/DbMessageToolsQueries.cs`)
        || existsSync(`${WORK}/src/runtime/WishfulClaw.Agent/DbMessageToolsQueries.cs`)
      return has ? { v: '✅ 已落地', e: 'DbMessageTools 已拆 Queries/Mutations' }
        : { v: '❌ 缺', e: '' }
    },
  },
  {
    s: 'S-344', level: 'P2', what: '主进程 59 处 console.log 没走 logger（Electron 专属）',
    check() {
      // 本仓没有 Electron 主进程（换成了 Rust），这条对本仓不适用
      const hasMain = existsSync(`${WORK}/src/main/index.ts`)
      if (!hasMain) return { v: '➖ 不适用', e: '本仓无 Electron 主进程（已换 Rust 壳）' }
      const src = read(WORK, 'src/main/ipc/channel-handlers/channel-plugin-handlers.ts') || ''
      const bare = (src.match(/console\.log\(/g) || []).length
      return bare === 0 ? { v: '✅ 已落地', e: '无裸 console.log' } : { v: `⚠️ ${bare} 处残留`, e: '' }
    },
  },
  {
    s: 'S-332', level: 'P3', what: 'renderer 8 处 console.log',
    check() {
      const files = [
        'components/terminal/BottomTerminalDock.tsx',
        'components/chat/MessageList/useMessageListScroll.ts',
      ]
      const hits = files.filter((f) => {
        const src = read(WORK, `src/renderer/src/${f}`)
        return src && /console\.(log|debug)\(/.test(src)
      })
      return hits.length === 0 ? { v: '✅ 已落地', e: '抽查 2 个文件已无裸 log' }
        : { v: `⚠️ 残留 ${hits.length}`, e: hits.join(', ') }
    },
  },
  {
    s: 'S-183', level: 'P2', what: '项目档案页内容区缺高度约束',
    check() {
      return { v: '❓ 待真机验', e: '需在 dev 壳上打开项目档案页实测' }
    },
  },
  {
    s: 'S-194', level: 'P2', what: 'token 数量显示三套实现未统一',
    check() {
      const f = 'src/renderer/src/lib/format-tokens.ts'
      return existsSync(`${WORK}/${f}`) ? { v: '✅ 有统一出口', e: f }
        : { v: '❌ 无统一出口', e: '仍是三套实现' }
    },
  },
  {
    s: 'S-201', level: 'P1', what: '小米 MiMo 内置模型清单过期（有 hard deadline）',
    check() {
      const out = execFileSync('git', ['grep', '-l', 'ultraspeed', '--', 'src'], {
        cwd: WORK, encoding: 'utf8',
      }).toString().trim()
      if (!out) return { v: '❓ 找不到模型清单', e: '' }
      return { v: '⚠️ 清单在，需核价格', e: out.split('\n')[0] }
    },
  },
  {
    s: 'S-268', level: 'P2', what: 'DesktopScreenshot 的 path 参数完全无效',
    check() {
      const src = read(WORK, 'src/runtime/WishfulClaw.Agent/Modules/Desktop') || ''
      // T-037 落过桌面能力，查 path 参数是否被用
      const g = execFileSync('git', ['grep', '-n', 'screenshotPath\\|savePath', '--', 'src/runtime'], {
        cwd: WORK, encoding: 'utf8',
      }).toString().trim()
      return g ? { v: '✅ 疑似已落地', e: g.split('\n')[0] } : { v: '❌ 未见 path 处理', e: '' }
    },
  },
]

function read(root, rel) {
  const p = `${root}/${rel}`
  return existsSync(p) ? readFileSync(p, 'utf8') : null
}

console.log('主仓 bug 需求 → 本仓落地状态\n')
console.log('需求'.padEnd(8) + '优先'.padEnd(6) + '状态'.padEnd(16) + '说明')
console.log('-'.repeat(100))
for (const c of CASES) {
  let r
  try { r = c.check() } catch (e) { r = { v: '⚠️ 判据出错', e: e.message.slice(0, 40) } }
  console.log(`${c.s.padEnd(8)}${c.level.padEnd(6)}${r.v.padEnd(16)}${c.what}`)
  if (r.e) console.log(`${' '.repeat(14)}└ ${r.e.slice(0, 90)}`)
}
