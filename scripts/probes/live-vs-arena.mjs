// T-089 关键判别：renderer 涨的 1.26 MB/次，是「活着的内存」还是「已释放但未归还 OS」？
//
// ## 为什么这一步比继续找分配点更重要
//
// 已经确证 renderer 单调上涨（R²=0.623，15 周期累计 +84 MB，同相位对照排除锯齿）。
// 但「Private Bytes 涨」有两种完全不同的成因，用户影响和修法都不一样：
//
//   A. 真泄漏：对象/缓冲还活着，谁也释放不掉 → 最终 OOM，必须找到持有者
//   B. 分配器高水位：内存已经 free 回分配器，但 PartitionAlloc 不还给 OS
//      → 不会 OOM，水位涨到「工作集峰值」就停，只是 RSS 难看
//
// 判据：
//   Working Set（WS）跟着 Private 一起涨 → A（页面是常驻的、被触碰过）
//   Private 涨但 WS 不跟 → B（虚拟已提交但物理页被 trim/从未触碰）
//
// 更硬的判据是 **EmptyWorkingSet**：主动把进程的物理页刷出去。
//   - 若是 A：刷完过一会 WS 又爬回来（活对象会被再次触碰）
//   - 若是 B：刷完 WS 大幅下降且**不再回来**（那些页本来就没有活数据）
//
// 这个手段不改任何应用代码、不动进程，只对**我们自己启动的** renderer PID 调用
// `SetProcessWorkingSetSize(-1,-1)`，等价于任务管理器里的「 emptying working set」。
//
// 用法: node live-vs-arena.mjs [--port 9334] [--clicks 40] [--wait 700]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const clicks = Number(argOf('--clicks', '40'))
const wait = Number(argOf('--wait', '700'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
if (!page) { console.error('no page'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})
let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout ' + method)), 300000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300))
  return r.result.value
}

const SEL = 'aside button[data-slot="context-menu-trigger"]'
const nSessions = await evalJs(`document.querySelectorAll('${SEL}').length`)
if (nSessions < 2) { console.error('侧栏会话不足 2 个'); ws.close(); process.exit(3) }

/** 取 renderer 的 pid / Private / WS，同时取 gpu 做旁证。 */
function snap() {
  const tree = sampleTree(0)
  const pick = (role) => {
    const rows = tree.rows.filter((x) => x.role === role)
    if (!rows.length) return { pid: 0, priv: 0, wsm: 0 }
    const r = rows.reduce((a, b) => (b.privMB > a.privMB ? b : a))
    return { pid: r.pid, priv: r.privMB, wsm: r.wsMB }
  }
  return { renderer: pick('renderer'), gpu: pick('gpu') }
}

/** 把指定 pid 的物理页刷出去（等价任务管理器「清空工作集」）。 */
function emptyWorkingSet(pid) {
  const ps = `
    $sig = '[DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);'
    $t = Add-Type -MemberDefinition $sig -Name W -Namespace Q -PassThru
    $p = Get-Process -Id ${pid} -ErrorAction Stop
    $null = $t::EmptyWorkingSet($p.Handle)
    'ok'
  `
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim()
  } catch (e) {
    return 'fail: ' + String(e.message).slice(0, 80)
  }
}

const f = (v) => v.toFixed(1)
const pad = (s, w) => String(s).padEnd(w)
const padL = (s, w) => String(s).padStart(w)

const s0 = snap()
console.log(`renderer pid=${s0.renderer.pid}  gpu pid=${s0.gpu.pid}  会话 ${nSessions} 个\n`)

console.log(`阶段 1：切 ${clicks} 次，把水位顶上去`)
for (let i = 1; i <= clicks; i++) {
  await evalJs(`(() => {
    const items = [...document.querySelectorAll('${SEL}')]
    const el = items[${i} % items.length]
    if (el) el.click()
    return items.length
  })()`).catch(() => {})
  await new Promise((r) => setTimeout(r, wait))
  if (i % 10 === 0) {
    const s = snap()
    console.log(`   ${String(i).padStart(3)} 次  Private ${f(s.renderer.priv).padStart(6)}  WS ${f(s.renderer.wsm).padStart(6)}  (gpu ${f(s.gpu.priv)})`)
  }
}

const before = snap()
console.log(`\n阶段 1 结束：Private ${f(before.renderer.priv)}  WS ${f(before.renderer.wsm)}`)

console.log(`\n阶段 2：清空 renderer 工作集（不改代码、不重启）`)
console.log('   ' + emptyWorkingSet(before.renderer.pid))
await new Promise((r) => setTimeout(r, 1500))
const justAfter = snap()
console.log(`   刷完立即：Private ${f(justAfter.renderer.priv)}  WS ${f(justAfter.renderer.wsm)}`)

console.log(`\n阶段 3：不做任何切换，等 30 秒看 WS 是否自己爬回来`)
for (let i = 1; i <= 3; i++) {
  await new Promise((r) => setTimeout(r, 10000))
  const s = snap()
  console.log(`   +${i * 10}s  Private ${f(s.renderer.priv).padStart(6)}  WS ${f(s.renderer.wsm).padStart(6)}`)
}

console.log(`\n阶段 4：再切 ${Math.floor(clicks / 2)} 次，看 Private 是否继续涨`)
const mid = snap()
const half = Math.floor(clicks / 2)
for (let i = 1; i <= half; i++) {
  await evalJs(`(() => {
    const items = [...document.querySelectorAll('${SEL}')]
    const el = items[${i} % items.length]
    if (el) el.click()
    return items.length
  })()`).catch(() => {})
  await new Promise((r) => setTimeout(r, wait))
}
const after = snap()

console.log(`\n${'='.repeat(76)}`)
console.log('判别结果')
console.log('='.repeat(76))
console.log(`Private:  ${f(s0.renderer.priv)} → ${f(before.renderer.priv)} → ${f(after.renderer.priv)} MB`)
console.log(`WS:       ${f(s0.renderer.wsm)} → ${f(before.renderer.wsm)} → ${f(justAfter.renderer.wsm)}（刷后）→ ${f(after.renderer.wsm)} MB`)
console.log(`\n阶段 1 期间：Private +${f(before.renderer.priv - s0.renderer.priv)}，WS +${f(before.renderer.wsm - s0.renderer.wsm)}`)
const wsFollows = (before.renderer.wsm - s0.renderer.wsm) > (before.renderer.priv - s0.renderer.priv) * 0.5
console.log(`WS 是否跟着 Private 涨：${wsFollows ? '是 → 页面常驻，活数据（倾向真泄漏）' : '否 → 提交了但物理页没留住（倾向分配器/虚拟内存）'}`)

const droppedBy = before.renderer.wsm - justAfter.renderer.wsm
console.log(`\n清空工作集回收了 ${f(droppedBy)} MB WS（占 Private 的 ${(droppedBy / before.renderer.priv * 100).toFixed(0)}%）`)
const cameBack = after.renderer.wsm - justAfter.renderer.wsm
console.log(`之后 WS 变化 +${f(cameBack)} MB`)
console.log(`\n判定：${cameBack > droppedBy * 0.5 ? '⚠️  活数据 —— WS 刷掉后自己爬回来了，是真泄漏' : '✅ 非活数据 —— 刷掉就不回来了，属分配器高水位/虚拟提交，不是真泄漏'}`)
ws.close()
