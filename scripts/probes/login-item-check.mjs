/*
 * T-070 验证：开机自启两条通道穿过壳到注册表。
 *
 * 走的是渲染层真实路径 `window.api.invoke` —— 也就是会拼 `:msgpack` 后缀的那条，
 * 不是 `window.electron.ipcRenderer.invoke`。这很关键：这两条通道**不在**
 * `MESSAGEPACK_INVOKE_CHANNELS` 里，壳侧必须按裸名匹配（`bridge_invoke` 剥后缀）。
 *
 * 副作用：真的会写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`。
 * 所以末尾一定关回去，并回读确认 —— 不能让开发机开机自启一个 debug 壳。
 *
 * 跑法：node scripts/probes/login-item-check.mjs
 */
import { execFileSync } from 'node:child_process'

const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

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

const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) {
    return { __exc: (r.result.exceptionDetails.exception?.description ?? '').slice(0, 400) }
  }
  return r.result?.result?.value
}

const api = (channel, args) =>
  ev(
    `window.api.invoke(${JSON.stringify(channel)}, ${JSON.stringify(args === undefined ? null : args)})`
  )

/** 注册表里有没有这个值 —— 判定必须落在 OS 上，不能只看 IPC 返回值。 */
const registryValue = () => {
  try {
    const out = execFileSync('reg', ['query', RUN_KEY], { encoding: 'utf8', windowsHide: true })
    const line = out.split(/\r?\n/).find((l) => /Wishful\s*Work/i.test(l))
    return line ? line.trim() : null
  } catch {
    return null // 键或值不存在时 reg 返回非 0
  }
}

const keyBefore = registryValue()
console.log('页面:', page.title, page.url)
console.log('起始注册表:', keyBefore ?? '(无 Wishful Claw 值)')

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`)
}

// 1) 读：裸布尔，且与注册表一致
const read0 = await api('app:get-login-item-settings')
check(
  'get 返回裸布尔',
  typeof read0 === 'boolean',
  `实际 ${JSON.stringify(read0)}`
)
check(
  'get 与注册表一致',
  typeof read0 === 'boolean' && read0 === Boolean(keyBefore),
  `ipc=${read0} registry=${Boolean(keyBefore)}`
)

// 2) 开：回读应为 true，注册表应出现值
const setOn = await api('app:set-login-item-settings', true)
const onKey = registryValue()
check('set(true) 回读 true', setOn === true, `实际 ${JSON.stringify(setOn)}`)
check('注册表出现自启值', Boolean(onKey), onKey ?? '(无)')

// 3) 关：回读应为 false，注册表值应消失
const setOff = await api('app:set-login-item-settings', false)
const offKey = registryValue()
check('set(false) 回读 false', setOff === false, `实际 ${JSON.stringify(setOff)}`)
check('注册表值已删除', !offKey, offKey ?? '(无)')

// 4) 非法入参：不能静默成功、也不能返回 undefined
//    这条通道走 msgpack 线，壳侧 `Err` 会被编码成 { error } 值，渲染端拿到的
//    是 undefined —— 开关会落到假值上。所以正确行为是「忽略入参 + 回读真实状态」。
const bad = await api('app:set-login-item-settings', 'not-a-bool')
check(
  '非布尔入参 → 回读真实状态',
  typeof bad === 'boolean' && bad === Boolean(registryValue()),
  `实际 ${JSON.stringify(bad)} registry=${Boolean(registryValue())}`
)

// 恢复现场：不管上面哪步失败，末尾都必须留成「关」
if (registryValue()) {
  await api('app:set-login-item-settings', false)
  console.log('收尾：注册表值已清掉 →', registryValue() ?? '(无)')
}

const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} PASS`)
ws.close()
process.exit(failed ? 1 : 0)
