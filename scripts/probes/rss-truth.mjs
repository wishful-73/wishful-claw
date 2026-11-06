/*
 * 判别：RSS 到底是「真占着」还是「Windows 工作集虚高」。
 *
 * 已知：切会话 12 轮，nodes/listeners 零漂移，V8 used 52~88 之间摆动，
 * backing 不动，但 RSS 涨。V8 全部记账加起来约 165 MB，RSS 却是 1000 MB。
 *
 * 两种可能：
 *   1. 真 native 分配（Skia picture / raster / 字体 / 解码位图）—— EmptyWorkingSet 之后再涨，且 Private 也高
 *   2. 工作集虚高（进程只是「碰过」这些页，Windows 不主动回收）—— EmptyWorkingSet 后 RSS 暴跌
 *
 * 判据：EmptyWorkingSet 前后对比 + PrivateMemorySize 对比。
 *   Private 降不下去 = 真分配；RSS 降下去而 Private 不降 = 虚高但已 committed。
 */
import { execFileSync } from 'node:child_process'

const PID = process.argv[2]
if (!PID) {
  console.log('用法: node rss-truth.mjs <renderer-pid>')
  process.exit(1)
}

const ps = (script) =>
  execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim()

const snap = () => {
  const out = ps(
    `$p = Get-Process -Id ${PID}; ` +
      `"$([math]::Round($p.WorkingSet64/1MB,1)) $([math]::Round($p.PrivateMemorySize64/1MB,1)) $([math]::Round($p.PagedMemorySize64/1MB,1)) $([math]::Round($p.VirtualMemorySize64/1MB,1))"`
  )
  const [ws, priv, paged, virt] = out.split(/\s+/).map(Number)
  return { ws, priv, paged, virt }
}

console.log('字段说明：WS=工作集(任务管理器看到的) / Private=私有提交 / Paged=分页 / Virtual=虚拟')
console.log('')
const before = snap()
console.log(`EmptyWorkingSet 之前: WS=${before.ws} Private=${before.priv} Paged=${before.paged} Virtual=${before.virt}`)

// EmptyWorkingSet 把工作集页刷回 standby，进程没真占的页会立刻掉出去
ps(
  `Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);'; ` +
    `[N.W]::EmptyWorkingSet((Get-Process -Id ${PID}).Handle) | Out-Null`
)
await new Promise((r) => setTimeout(r, 1500))
const after = snap()
console.log(`EmptyWorkingSet 之后: WS=${after.ws} Private=${after.priv} Paged=${after.paged} Virtual=${after.virt}`)
console.log('')
console.log(`WS 变化: ${(after.ws - before.ws).toFixed(1)} MB`)
console.log(`Private 变化: ${(after.priv - before.priv).toFixed(1)} MB`)
console.log('')
console.log(
  after.priv / before.priv > 0.9
    ? '→ Private 基本没降：内存是真分配压着，不是工作集虚高。'
    : '→ Private 大幅下降：主要是工作集虚高。'
)
