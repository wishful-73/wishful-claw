// T-089 定向：切换会话时 worker 侧内存 + 会话缓存驻留规模是否在涨。
//
// 背景：T-091 修好「dev 构建 Debug / 壳加载 Release」之后重测 attribute-process，
// worker 也出现在增量表里（0.47 MB/次）。此前所有 worker 侧结论都是在旧 Release 产物上得出的。
//
// T-039 留下了两条诊断通道：
//   worker/memory        → ManagedBytes / HeapBytes / FragmentedBytes / WorkingSetBytes / LOH
//   worker/session-cache → 会话缓存驻留规模（static 字典有没有无限膨胀）
//
// 本脚本切会话 N 次，每轮记录这两条通道，看缓存条数/字节是否随切换次数单调增长。
//
// 用法: node worker-cache-test.mjs [--port 9334] [--clicks 20] [--wait 800]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const clicks = Number(argOf('--clicks', '20'))
const wait = Number(argOf('--wait', '800'))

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
    setTimeout(() => reject(new Error('timeout ' + method)), 120000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 400))
  return r.result.value
}

// 用 worker 直通通道，绕过 ipcClient 的 msgpack 分派
const boot = await evalJs(`(async () => {
  const m = await import(/* @vite-ignore */ '/src/lib/ipc/ipc-client.ts')
  window.__ipc = m.ipcClient
  return 'ok'
})()`)
console.log('引导：' + boot)

const probe = async () => {
  const [mem, cache] = await Promise.all([
    evalJs(`window.__ipc.invoke('worker/memory', {})`).catch((e) => ({ error: String(e.message).slice(0, 100) })),
    evalJs(`window.__ipc.invoke('worker/session-cache', {})`).catch((e) => ({ error: String(e.message).slice(0, 100) }))
  ])
  return { mem, cache }
}

const first = await probe()
console.log('\n启动快照：')
console.log('  worker/memory       ', JSON.stringify(first.mem))
console.log('  worker/session-cache', JSON.stringify(first.cache))

// 找可点击的会话项（侧栏），与 attribute-process.mjs:54 完全同口径
const SEL = 'aside button[data-slot="context-menu-trigger"]'
const n = await evalJs(`document.querySelectorAll('${SEL}').length`)
console.log(`\n可点击会话项：${n}`)
if (n < 2) { console.error('侧栏会话不足 2 个，本轮数据无效'); ws.close(); process.exit(3) }

const pad = (s, w) => String(s).padEnd(w)
const padL = (s, w) => String(s).padStart(w)

console.log('\n' + pad('轮', 4) + padL('workerMB', 10) + padL('managed', 10) + padL('LOH', 9) + padL('frag', 9) + padL('cacheCount', 12) + padL('cacheBytes', 12))
console.log('-'.repeat(68))

const rows = []
for (let i = 0; i <= clicks; i++) {
  if (i > 0) {
    await evalJs(`(() => {
      const items = [...document.querySelectorAll('${SEL}')]
      const el = items[${i} % items.length]
      if (el) el.click()
      return items.length
    })()`).catch(() => {})
    await new Promise((r) => setTimeout(r, wait))
  }

  const { mem, cache } = await probe()
  const tree = sampleTree(0)
  const wmb = tree.rows.find((x) => x.role === 'worker')?.privMB ?? -1

  // 字段名兼容：不同版本可能是 managedBytes / heapBytes 等
  const managed = (mem?.managedBytes ?? mem?.ManagedBytes ?? 0) / 1048576
  const loh = (mem?.lohBytes ?? mem?.LohBytes ?? 0) / 1048576
  const frag = (mem?.fragmentedBytes ?? mem?.FragmentedBytes ?? 0) / 1048576
  const count = cache?.count ?? cache?.sessionCount ?? cache?.entries ?? cache?.sessionCacheCount ?? -1
  const bytes = (cache?.bytes ?? cache?.totalBytes ?? cache?.sessionCacheBytes ?? 0) / 1048576

  rows.push({ wmb, managed, loh, frag, count, bytes })
  console.log(
    pad(i, 4) + padL(wmb.toFixed(1), 10) + padL(managed.toFixed(1), 10) +
    padL(loh.toFixed(1), 9) + padL(frag.toFixed(1), 9) + padL(count, 12) + padL(bytes.toFixed(2), 12)
  )
}

const firstRow = rows[0]
const lastRow = rows[rows.length - 1]
console.log('-'.repeat(68))
console.log(`\nworker Private: ${firstRow.wmb.toFixed(1)} → ${lastRow.wmb.toFixed(1)} MB（Δ ${(lastRow.wmb - firstRow.wmb).toFixed(1)}，${((lastRow.wmb - firstRow.wmb) / clicks).toFixed(2)} MB/次）`)
console.log(`managed:        ${firstRow.managed.toFixed(1)} → ${lastRow.managed.toFixed(1)} MB`)
console.log(`LOH:            ${firstRow.loh.toFixed(1)} → ${lastRow.loh.toFixed(1)} MB`)
console.log(`frag:           ${firstRow.frag.toFixed(1)} → ${lastRow.frag.toFixed(1)} MB`)
console.log(`缓存条数:       ${firstRow.count} → ${lastRow.count}`)
console.log(`缓存字节:       ${firstRow.bytes.toFixed(2)} → ${lastRow.bytes.toFixed(2)} MB`)

const cacheGrew = Number(lastRow.count) > Number(firstRow.count)
console.log(cacheGrew ? '\n⚠️  会话缓存条数随切换增长 —— worker 侧真泄漏' : '\n✅ 会话缓存条数不随切换增长（有上限或按会话淘汰）')
ws.close()
