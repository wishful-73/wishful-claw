// 渠道配置**写路径**实测：update / settings-set 是否真的落库。
// 用法: node scripts/probes/channel-write-probe.mjs --port 9334
//
// 为什么单独一条探针：「读得到」和「写得进」是两个独立故障面。
// `plugin:update` 走的是 worker 的 `channel/config-update`（merge patch），
// 而 `plugin:settings-set` 的形状跟 worker 回包**不一致**（要被壳重新组装成
// `{ settings }`），这两处任何一处写错都只会表现为「改了但没保存」，
// 界面上看不出错误。所以必须读回来对比，不能只看返回值。
//
// 安全约束：只改**自有 dev 数据目录**里的配置，且写前记录原值、验完必须还原。
// 如果探测到数据目录不是 `-dev` 结尾，直接拒绝执行。

const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && t.url.includes('5273')) ?? targets.find((t) => t.type === 'page')
if (!page) {
  console.error('找不到页面')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true })
})

let id = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})

const evaluate = (expression, awaitPromise = false) =>
  new Promise((res, rej) => {
    const i = ++id
    pending.set(i, (m) => {
      if (m.result?.exceptionDetails) {
        return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400)))
      }
      res(m.result?.result?.value)
    })
    ws.send(JSON.stringify({
      id: i,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise, returnByValue: true }
    }))
  })

const invoke = (channel, payload) =>
  evaluate(`window.api.invoke(${JSON.stringify(channel)}, ${JSON.stringify(payload)})`, true)

// ── 0. 安全闸：必须跑在 dev 数据目录 ──
const dirName = await evaluate(`window.api.projectDirName ?? null`)
console.log(`数据目录标记：${dirName}`)
if (!dirName || !String(dirName).includes('-dev')) {
  console.error(`拒绝执行：数据目录不是 dev（${dirName}）。写路径探针只能跑在隔离环境。`)
  ws.close()
  process.exit(3)
}

console.log('\n── 1. plugin:update 写路径 ' + '─'.repeat(42))

// 取一条真实实例（不新建，避免留垃圾）
const plugins = await invoke('plugin:list')
if (!Array.isArray(plugins) || plugins.length === 0) {
  console.error('没有渠道实例，无法测写路径')
  ws.close()
  process.exit(4)
}

const target = plugins.find((p) => p.type === 'telegram-bot') ?? plugins[0]
const originalwsUrl = target.config?.wsUrl ?? ''
const probeValue = `probe-${Date.now()}`

console.log(`目标实例 ${target.id} (${target.type})`)
console.log(`原 wsUrl 值：${JSON.stringify(originalwsUrl)}`)

let failures = 0

const updateResult = await invoke('plugin:update', {
  id: target.id,
  patch: { config: { ...target.config, wsUrl: probeValue } }
})
console.log(`plugin:update 返回：${JSON.stringify(updateResult)}`)
if (updateResult?.success !== true) {
  console.log('  ❌ update 未报告成功')
  failures++
}

// 读回验证 —— 不看返回值，看落库
const afterUpdate = (await invoke('plugin:list')).find((p) => p.id === target.id)
const readBack = afterUpdate?.config?.wsUrl
if (readBack === probeValue) {
  console.log(`  ✅ 落库成功（读回 ${JSON.stringify(readBack)}）`)
} else {
  console.log(`  ❌ 读回不一致：期望 ${probeValue}，实际 ${JSON.stringify(readBack)}`)
  failures++
}

// 还原
const restoreResult = await invoke('plugin:update', {
  id: target.id,
  patch: { config: { ...target.config, wsUrl: originalwsUrl } }
})
const afterRestore = (await invoke('plugin:list')).find((p) => p.id === target.id)
const restored = afterRestore?.config?.wsUrl ?? ''
if (restored === originalwsUrl) {
  console.log(`  ✅ 已还原为 ${JSON.stringify(originalwsUrl)}`)
} else {
  console.log(`  ❌ 还原失败：期望 ${JSON.stringify(originalwsUrl)}，实际 ${JSON.stringify(restored)}`)
  failures++
}

console.log('\n── 2. plugin:settings-set 写路径 ' + '─'.repeat(38))

const settingsBefore = await invoke('plugin:settings-get')
console.log(`原设置：${JSON.stringify(settingsBefore)}`)

const flipped = { ...settingsBefore, shellRequiresApproval: !settingsBefore?.shellRequiresApproval }
const setResult = await invoke('plugin:settings-set', flipped)
// 渲染层读的是 result.settings，不是 worker 的 {success}
if (!setResult || typeof setResult !== 'object' || !setResult.settings) {
  console.log(`  ❌ 返回形状不对（渲染层读 result.settings）：${JSON.stringify(setResult)}`)
  failures++
} else if (setResult.error) {
  console.log(`  ❌ 返回错误：${setResult.error}`)
  failures++
} else {
  console.log(`  ✅ 返回 { settings } 形状正确`)
  const readSettings = await invoke('plugin:settings-get')
  if (readSettings?.shellRequiresApproval === flipped.shellRequiresApproval) {
    console.log(`  ✅ 读回一致（shellRequiresApproval=${readSettings.shellRequiresApproval}）`)
  } else {
    console.log(`  ❌ 读回不一致：期望 ${flipped.shellRequiresApproval}，实际 ${readSettings?.shellRequiresApproval}`)
    failures++
  }
}

// 还原设置
await invoke('plugin:settings-set', settingsBefore)
const settingsFinal = await invoke('plugin:settings-get')
if (settingsFinal?.shellRequiresApproval === settingsBefore?.shellRequiresApproval) {
  console.log(`  ✅ 设置已还原`)
} else {
  console.log(`  ❌ 设置还原失败：${JSON.stringify(settingsFinal)}`)
  failures++
}

console.log('\n' + '─'.repeat(60))
console.log(failures === 0 ? '判定：PASS —— 写路径可用且已还原' : `判定：FAIL —— ${failures} 项失败`)

ws.close()
process.exit(failures === 0 ? 0 : 1)
