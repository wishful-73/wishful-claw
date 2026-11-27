// 缺口通道批量运行时判定：把 68 条「有真实调用方的缺口」一次打完，
// 分出「假缺口」和「真缺口」。
//
// 用法：
//   node scripts/probes/gap-runtime-triage.mjs                    # 用内置清单
//   node scripts/probes/gap-runtime-triage.mjs --file gap.txt     # 从文件读（一行一个）
//   node scripts/probes/gap-runtime-triage.mjs --port 9334
//
// 背景（T-121）：静态扫描 `ipc-gap-scan.mjs` 的判据是「Rust 源码里有没有这个字面量」。
// 兜底逻辑（`guess_worker_method`）会把 `域:动作` 猜成 `域/动作`，猜对了就通 ——
// 但它没有字面量，所以静态看不见。这类通道在缺口清单里是**假缺口**：
// 补它等于给一条已经通的路加一段没人走的分支。
//
// 判据只看一件事：**worker 是不是明确说「不认识这个方法」**。
//   - 回 `{error:"Unsupported method: x/y"}` 或壳侧 reject「在壳侧没有实现」 ⇒ 真缺口
//   - 回任何**业务**结果（含参数非法的报错）                            ⇒ 假缺口（管道通）
//
// 参数一律传 `{}`。理由：本脚本判的是「通道通不通」，不是「功能对不对」。
// 传空对象时业务侧大概率报「缺参数」——那正是我们要的证据（说明它接到了业务逻辑）。

const argv = process.argv.slice(2)
const argValue = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const port = argValue('--port', '9334')
const file = argValue('--file', null)

// 内置清单：2026-11-07 `ipc-gap-scan.mjs` 报的 68 条「有真实调用方的缺口」。
// 传 --file 可覆盖。
const BUILTIN = [
  'ssh:fs:read-file-binary', 'plugin:exec', 'ssh:fs:list-dir', 'ssh:fs:read-file',
  'ssh:fs:stat-path', 'ssh:fs:write-file', 'process:kill', 'ssh:connection:list',
  'terminal:input', 'terminal:resize', 'terminal:create', 'terminal:close',
  'terminal:execute', 'ssh:connect', 'ssh:disconnect', 'ssh:connection:save',
  'ssh:connection:delete', 'ssh:connection:test', 'ssh:fs:mkdir', 'ssh:fs:remove',
  'ssh:fs:rename', 'ssh:fs:write-file-binary', 'ssh:fs:home-dir', 'ssh:fs:exists',
  'ssh:fs:glob', 'ssh:fs:grep', 'ssh:shell:exec', 'ssh:port-forward:start',
  'ssh:port-forward:stop', 'ssh:port-forward:list', 'ssh:sftp:list', 'ssh:sftp:read',
  'ssh:sftp:write', 'ssh:sftp:delete', 'mcp:connect', 'mcp:disconnect',
  'mcp:server-info', 'mcp:all-servers-info', 'browser:set-device',
  'browser:clear-cookies', 'browser:import-cookies', 'extension:update',
  'extension:remove', 'extension:read-asset', 'extension:install-from-folder',
  'plugin-asset:cancel', 'plugin-asset:list', 'plugin-asset:read', 'plugin-asset:write',
  'plugin-asset:delete', 'plugin-asset:stat', 'plugin:list', 'plugin:install',
  'plugin:uninstall', 'plugin:set-enabled', 'plugin:get-config', 'plugin:set-config',
  'plugin:execute-tool', 'plugin:view:open', 'plugin:view:close', 'plugin:view:status',
  'process:list', 'process:write', 'commands:load'
]

const channels = file
  ? (await import('node:fs')).readFileSync(file, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  : BUILTIN

async function findPage() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  const list = await res.json()
  const page =
    list.find((t) => t.type === 'page' && t.url.includes('index.html')) ||
    list.find((t) => t.type === 'page')
  if (!page) throw new Error('没找到 page 目标（壳没加载完？）')
  return page
}

function evaluate(wsUrl, expression, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      try { ws.close() } catch {}
      reject(new Error('timeout'))
    }, timeoutMs)
    ws.onopen = () =>
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    ws.onmessage = (msg) => {
      const data = JSON.parse(msg.data)
      if (data.id !== 1) return
      clearTimeout(timer)
      ws.close()
      resolve(data.result)
    }
    ws.onerror = (err) => { clearTimeout(timer); reject(err) }
  })
}

const page = await findPage()
const UNSUPPORTED = /Unsupported method|在壳侧没有实现/

const fake = []
const real = []
const other = []

console.log(`\n缺口通道运行时判定 · CDP :${port} · ${channels.length} 条`)
console.log('='.repeat(100))
console.log('通道'.padEnd(34) + '判定'.padEnd(12) + '证据')
console.log('-'.repeat(100))

for (const channel of channels) {
  const expression = `(async () => {
    try {
      const value = await window.api.invoke(${JSON.stringify(channel)}, {})
      return JSON.stringify({ ok: true, payload: JSON.stringify(value) })
    } catch (error) {
      return JSON.stringify({ ok: false, message: String((error && error.message) || error) })
    }
  })()`

  let parsed
  try {
    const result = await evaluate(page.webSocketDebuggerUrl, expression)
    parsed = JSON.parse(result?.result?.value || 'null')
  } catch (error) {
    console.log(channel.padEnd(34) + 'CDP_FAIL'.padEnd(12) + error.message)
    continue
  }
  if (!parsed) {
    console.log(channel.padEnd(34) + 'NO_RESULT'.padEnd(12) + 'CDP 没返回')
    continue
  }

  const evidence = parsed.ok ? parsed.payload : parsed.message

  if (UNSUPPORTED.test(evidence || '')) {
    real.push(channel)
    const brief = (evidence || '').slice(0, 50)
    console.log(channel.padEnd(34) + '真缺口'.padEnd(12) + brief)
  } else if (parsed.ok) {
    fake.push(channel)
    const brief = (evidence || '').slice(0, 50)
    console.log(channel.padEnd(34) + '假缺口'.padEnd(12) + brief)
  } else {
    other.push(channel)
    const brief = (evidence || '').slice(0, 50)
    console.log(channel.padEnd(34) + '其它错误'.padEnd(12) + brief)
  }
}

console.log('-'.repeat(100))
console.log(`\n汇总：假缺口 ${fake.length} · 真缺口 ${real.length} · 其它错误 ${other.length}`)

if (fake.length > 0) {
  console.log('\n[假缺口] 管道本来就是通的，别补（兜底猜对了，静态扫描看不见）：')
  for (const c of fake) console.log('  - ' + c)
}
if (other.length > 0) {
  console.log('\n[其它错误] 不是「缺方法」，要单独看：')
  for (const c of other) console.log('  - ' + c)
}
if (real.length > 0) {
  console.log('\n[真缺口] 确实没实现：')
  for (const c of real) console.log('  - ' + c)
}
