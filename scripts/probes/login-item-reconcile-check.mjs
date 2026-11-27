/*
 * T-070 ③ 判据：启动自愈（reconcile）真的会把注册表里那条**快照**改回来。
 *
 * 分两段跑，因为中间必须重启壳 —— 自愈只在启动时发生：
 *
 *   node scripts/probes/login-item-reconcile-check.mjs arm
 *     → 通过 CDP 打开自启，然后把注册表值**篡改成一条不存在的路径**
 *       （等价于 T-053 改名后的老条目：开关显示「开」，开机什么也不会起）
 *
 *   （重启 dev 壳）
 *
 *   node scripts/probes/login-item-reconcile-check.mjs verify
 *     → 期望值已被改回当前 exe；然后关回自启，末尾必须不留条目
 */
import { execFileSync } from 'node:child_process'

const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const VALUE = 'Wishful Claw'
const EXE = 'D:\\claw\\wishful-claw\\src\\tauri\\target\\debug\\wishful-claw.exe'
const BOGUS = 'C:\\definitely-not-here\\wishful-claw.exe'

const phase = process.argv[2]
if (!['arm', 'verify'].includes(phase)) {
  console.error('用法：node login-item-reconcile-check.mjs arm|verify')
  process.exit(2)
}

const regQuery = () => {
  try {
    const out = execFileSync('reg', ['query', RUN_KEY, '/v', VALUE], {
      encoding: 'utf8',
      windowsHide: true,
      // stderr 必须吞掉：值不存在时 reg 会往 stderr 写「系统找不到指定的注册表项」，
      // PowerShell 会把它当成 NativeCommandError，脚本明明全绿却以 1 退出。
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const line = out.split(/\r?\n/).find((l) => l.includes(VALUE))
    return line ? line.trim() : null
  } catch {
    return null // 值不存在 ⇒ reg 返回非 0
  }
}

const regSet = (data) =>
  execFileSync('reg', ['add', RUN_KEY, '/v', VALUE, '/t', 'REG_SZ', '/d', data, '/f'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore']
  })

const regDel = () => {
  try {
    execFileSync('reg', ['delete', RUN_KEY, '/v', VALUE, '/f'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    /* 本来就没有 */
  }
}

// ── CDP ──
const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) {
  console.error('没找到 page 目标，壳没起来？')
  process.exit(2)
}
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) {
    waits.delete(m.id)
    w(m)
  }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))
const api = async (channel, arg) => {
  const r = await send('Runtime.evaluate', {
    expression: `window.api.invoke(${JSON.stringify(channel)}, ${JSON.stringify(arg)})`,
    returnByValue: true,
    awaitPromise: true
  })
  return r.result?.result?.value
}

try {
  if (phase === 'arm') {
    const on = await api('app:set-login-item-settings', true)
    console.log('自启已开，回读:', on)
    const before = regQuery()
    console.log('篡改前:', before)
    regSet(BOGUS)
    console.log('篡改后:', regQuery())
    console.log('\n现在重启 dev 壳，再跑 verify')
  } else {
    const after = regQuery()
    console.log('重启后:', after ?? '(值不存在 —— 自愈没跑或条目被删了)')
    // 判据：值存在 **且** 被改回当前 exe，且不含那条假路径
    const repaired = Boolean(after && after.includes(EXE) && !after.includes('definitely-not-here'))
    console.log(repaired ? 'PASS  启动自愈把条目改回了当前 exe' : 'FAIL  条目没被改回当前 exe')

    const off = await api('app:set-login-item-settings', false)
    const gone = regQuery()
    console.log(off === false && !gone ? 'PASS  关回自启并清掉条目' : `FAIL  收尾: ipc=${off} reg=${gone}`)
    if (gone) {
      regDel()
      console.log('收尾：已强制删除残留条目')
    }
    ws.close()
    process.exit(repaired && off === false && !gone ? 0 : 1)
  }
} finally {
  ws.close()
}
