/*
 * T-093 探针：Blink 解码位图缓存是否随「独立图片资源数量」无界增长。
 *
 * 背景：兄弟反馈「反复截图 / 读图，几分钟把 renderer 顶到 2–4 GB」。
 * T-089（performance.measure）已单独修掉，这一条是另一条链路：图片解码位图
 * 不在 V8 堆里，前面所有 JS 账户都照不到，只能看进程 Private。
 *
 * 做法：同一份图片字节造 N 个**独立资源**（blob URL / data URL 各一组），
 * 每组都是「插入 → 等 decode → 移除」，再看 renderer Private 涨多少。
 *   - 若每张都留 ~W*H*4 字节 → 解码位图被无界缓存，需要前端控制
 *   - 若涨得很少 → Blink 有预算内的淘汰，这条链路不是元凶
 *
 * 用法：node image-cache-test.mjs [N]
 */
import { execSync } from 'node:child_process'

const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const N = Number(process.argv[2] || 30)

/**
 * 找 dev 壳的 renderer。
 *
 * Tauri/WebView2 的 renderer 命令行**没有** `--wishful-project-dir`（那是 Electron
 * 的附加参数），所以不能靠它认主窗口。可靠路径：监听 CDP 端口的 browser 进程 →
 * 向下遍历整个子树 → 取 `--type=renderer` 的。
 * 正式版 WishfulClaw 的 WebView2 是另一棵树，不会被误算。
 */
function findRendererPids() {
  const ps = [
    `$browser = (Get-NetTCPConnection -LocalPort ${CDP} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
    `if (-not $browser) { '' ; exit }`,
    `$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'msedgewebview2.exe' }`,
    `$kids = @{}`,
    `foreach ($p in $all) { if (-not $kids.ContainsKey($p.ParentProcessId)) { $kids[$p.ParentProcessId] = @() } ; $kids[$p.ParentProcessId] += $p }`,
    `$queue = New-Object System.Collections.Queue`,
    `$queue.Enqueue($browser)`,
    `$out = @()`,
    `while ($queue.Count -gt 0) {`,
    `  $cur = $queue.Dequeue()`,
    `  if (-not $kids.ContainsKey($cur)) { continue }`,
    `  foreach ($k in $kids[$cur]) {`,
    `    if ($k.CommandLine -like '*--type=renderer*') { $out += $k.ProcessId }`,
    `    $queue.Enqueue($k.ProcessId)`,
    `  }`,
    `}`,
    `$out -join ','`
  ].join('; ')
  const out = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8' }).trim()
  return out ? out.split(',').map((s) => Number(s.trim())).filter(Boolean) : []
}

/** 单个进程的 Private / WS（MB）。内层只用单引号 —— 双引号会被 cmd 层吃掉。 */
function memOf(pid) {
  const ps = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { '{0} {1}' -f [math]::Round($p.PrivateMemorySize64/1MB,1), [math]::Round($p.WorkingSet64/1MB,1) } else { '0 0' }`
  const out = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8' }).trim()
  const [priv, ws] = out.split(' ')
  return { privateMB: Number(priv) || 0, workingSetMB: Number(ws) || 0 }
}

/** 所有 renderer 求和 + 逐个明细。 */
function privateMb(pids, label) {
  const rows = pids.map((pid) => ({ pid, ...memOf(pid) }))
  const sum = {
    label,
    privateMB: +rows.reduce((a, r) => a + r.privateMB, 0).toFixed(1),
    workingSetMB: +rows.reduce((a, r) => a + r.workingSetMB, 0).toFixed(1)
  }
  const detail = rows.map((r) => `${r.pid}:${r.privateMB}`).join(' ')
  console.log(
    `  ${label.padEnd(22)} Private ${String(sum.privateMB).padStart(7)} MB   WS ${String(sum.workingSetMB).padStart(7)} MB   [${detail}]`
  )
  return sum
}

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1'))
if (!page) {
  console.log('没有 page target')
  process.exit(1)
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

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    includeCommandLineAPI: true
  })
  if (r.result?.exceptionDetails) {
    throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400))
  }
  return r.result?.result?.value
}

const rendererPids = findRendererPids()
if (!rendererPids.length) {
  console.log('找不到 renderer PID')
  process.exit(1)
}
console.log(`renderer PIDs ${rendererPids.join(',')}，N=${N}\n`)

// 造一张 1600×1200 的噪声图（JPEG，解码后 = 1600*1200*4 = 7.32 MB 位图）
const makeImg = `(async () => {
  const w = 1600, h = 1200
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  const ctx = c.getContext('2d')
  const img = ctx.createImageData(w, h)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    d[i] = (i * 7) & 255; d[i+1] = (i * 13) & 255; d[i+2] = (i * 29) & 255; d[i+3] = 255
  }
  ctx.putImageData(img, 0, 0)
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92))
  const buf = await blob.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  window.__imgBytes = bytes
  window.__imgB64 = btoa(bin)
  return { jpegKB: Math.round(buf.byteLength / 1024), decodedMB: +(w*h*4/1048576).toFixed(2) }
})()`

const meta = await evaluate(makeImg)
console.log(`测试图：JPEG ${meta.jpegKB} KB → 解码位图 ${meta.decodedMB} MB/张\n`)

await send('HeapProfiler.collectGarbage')

/** 插入 N 张独立资源、等全部 decode、再全部移除。 */
const round = (scheme) => `(async () => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:-99999px;top:0;width:1600px;height:1200px'
  document.body.appendChild(host)
  const urls = []
  for (let i = 0; i < ${N}; i++) {
    if ('${scheme}' === 'blob') {
      // 同一份字节 → 独立 Blob 对象 → 独立 blob URL（独立图片资源）
      urls.push(URL.createObjectURL(new Blob([window.__imgBytes], { type: 'image/jpeg' })))
    } else {
      // 同一份 base64 + 不同 fragment → 不同 URL，解码内容相同
      urls.push('data:image/jpeg;base64,' + window.__imgB64 + '#r' + i)
    }
  }
  const imgs = urls.map((u) => {
    const el = document.createElement('img')
    el.src = u
    el.width = 1600; el.height = 1200
    host.appendChild(el)
    return el
  })
  const decoded = await Promise.all(imgs.map((el) =>
    el.decode().then(() => true, () => false)
  ))
  const ok = decoded.filter(Boolean).length
  imgs.forEach((el) => { el.removeAttribute('src'); el.remove() })
  host.remove()
  if ('${scheme}' === 'blob') urls.forEach((u) => URL.revokeObjectURL(u))
  await new Promise((r) => setTimeout(r, 1500))
  return { requested: ${N}, decodedOk: ok }
})()`

console.log('【A】blob URL（可控生命周期）')
const bp = privateMb(rendererPids, 'baseline')
const aRes = await evaluate(round('blob'))
await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 2000))
const aEnd = privateMb(rendererPids, 'after blob round')
console.log(`  decode 成功 ${aRes.decodedOk}/${aRes.requested}，净增 ${(aEnd.privateMB - bp.privateMB).toFixed(1)} MB\n`)

await new Promise((r) => setTimeout(r, 3000))

console.log('【B】data URL（Blink 内部缓存）')
const cp = privateMb(rendererPids, 'baseline')
const bRes = await evaluate(round('data'))
await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 2000))
const bEnd = privateMb(rendererPids, 'after data round')
console.log(`  decode 成功 ${bRes.decodedOk}/${bRes.requested}，净增 ${(bEnd.privateMB - cp.privateMB).toFixed(1)} MB\n`)

const decodedTotal = meta.decodedMB * N
console.log('── 判读 ──')
console.log(`  ${N} 张全留 = ${decodedTotal.toFixed(0)} MB；`)
console.log(`  blob 净增 ${(aEnd.privateMB - bp.privateMB).toFixed(1)} MB / data 净增 ${(bEnd.privateMB - cp.privateMB).toFixed(1)} MB`)
const heap = await evaluate(
  '(() => { const m = performance.memory; return m ? { used: Math.round(m.usedJSHeapSize/1048576), total: Math.round(m.totalJSHeapSize/1048576) } : null })()'
)
console.log(`  V8 堆：${JSON.stringify(heap)}`)

ws.close()
