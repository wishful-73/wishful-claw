/*
 * T-038 验证（第二版）：`:msgpack` 通道拿回来的是**编码后的字节**，不是解析后的值 ——
 * 渲染层用 `invokeMessagePackBinary` 自己解（`binary-ipc.ts` 的 `decodeMessagePackPayload`）。
 * 所以判据必须「按字节解码后数行」，不能像第一版那样直接对返回值数长度。
 *
 * 三条通道分三档，结论必须分开：
 *   - `db:messages:list-locator:msgpack`  **有真实消费方**（`useMessageListData.ts:294`）
 *     ⇒ 必须 PASS 且行数 > 0；
 *   - `db:messages:list-page:msgpack`     渲染层零调用方，但壳能路由到 worker
 *     ⇒ 期望 PASS（能路由），这是「不是死通道」的证据；
 *   - `db:messages:request-context:msgpack` / `window-around:msgpack`
 *     worker 侧**根本没有这两个方法** ⇒ 期望**明确报错**，不能是空载荷假成功。
 *
 * 跑法：node scripts/probes/db-msgpack-route-check.mjs
 * 只读，不写库。
 */
import { decode } from '@msgpack/msgpack'

const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'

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
    return { __exc: (r.result.exceptionDetails.exception?.description ?? '').slice(0, 300) }
  }
  return r.result?.result?.value
}

/**
 * 调一次 `:msgpack` 通道并把字节带回来解码。
 * 走 base64：CDP 的 `returnByValue` 会把 Uint8Array 摊成 `{0:…,1:…}`，一万多键，慢且易错。
 */
const apiBytes = async (channel, args) => {
  const payload = JSON.stringify(args === undefined ? null : args)
  const encoded = await ev(`(async () => {
    const r = await window.api.invoke(${JSON.stringify(channel)}, ${payload})
    if (r instanceof Uint8Array) {
      let s = ''
      const CHUNK = 0x8000
      for (let i = 0; i < r.length; i += CHUNK) {
        s += String.fromCharCode.apply(null, r.subarray(i, i + CHUNK))
      }
      return { kind: 'bytes', b64: btoa(s) }
    }
    return { kind: typeof r, value: r }
  })()`)
  if (encoded?.__exc) return { kind: 'exception', message: encoded.__exc }
  if (encoded?.kind === 'bytes') {
    const buf = Buffer.from(encoded.b64, 'base64')
    try {
      return { kind: 'decoded', value: decode(buf), bytes: buf.length }
    } catch (error) {
      return { kind: 'undecodable', message: String(error), bytes: buf.length }
    }
  }
  return { kind: encoded?.kind ?? 'unknown', value: encoded?.value }
}

const countOf = (value) => {
  if (Array.isArray(value)) return value.length
  if (value && typeof value === 'object') {
    for (const key of ['rows', 'items', 'messages', 'data']) {
      if (Array.isArray(value[key])) return value[key].length
    }
    if (value.error) return `error=${String(value.error).slice(0, 200)}`
  }
  return typeof value
}

const raw = await ev(`window.api.workerRequest('db/sessions-list', {})`)
const sessions = Array.isArray(raw) ? raw : raw?.rows ?? raw?.sessions ?? []
if (!sessions.length) {
  console.error('sessions-list 没拿到会话，无法测：', JSON.stringify(raw).slice(0, 300))
  process.exit(2)
}
const sid = sessions[0].id
console.log(`页面: ${page.title}`)
console.log(`会话: ${sid}（共 ${sessions.length} 条）\n`)

let failures = 0
const judge = (name, outcome, predicate, note) => {
  const ok = predicate(outcome)
  if (!ok) failures += 1
  const detail =
    outcome.kind === 'decoded'
      ? `${outcome.kind} ${countOf(outcome.value)} 行 / ${outcome.bytes} 字节`
      : outcome.kind === 'exception'
        ? `exception ${outcome.message}`
        : `${outcome.kind} ${JSON.stringify(outcome.value)?.slice(0, 160)}`
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`      ${detail}${note ? `  —— ${note}` : ''}`)
  return ok
}

// `db:messages:list-locator` 是 `ParamShape::Wrap("sessionId")`：入参本身是那个标量，
// 照抄 electron 的 `ipcMain.handle(..., (e, sessionId))`。传 `{sessionId}` 会被再包一层，
// worker 报「Missing required field: sessionId」—— 第一版脚本就栽在这。
judge(
  'db:messages:list-locator:msgpack（有真实消费方）',
  await apiBytes('db:messages:list-locator:msgpack', sid),
  (o) => o.kind === 'decoded' && (countOf(o.value) ?? 0) > 0,
  'useMessageListData.ts:294'
)

judge(
  'db:messages:list-page:msgpack（无消费方，但必须能路由）',
  await apiBytes('db:messages:list-page:msgpack', { sessionId: sid, limit: 20, offset: 0 }),
  (o) => o.kind === 'decoded',
  '壳的猜名路径 db:messages-list-page'
)

for (const channel of ['db:messages:request-context:msgpack', 'db:messages:window-around:msgpack']) {
  judge(
    `${channel}（worker 无此方法 ⇒ 必须报错）`,
    await apiBytes(channel, { sessionId: sid }),
    (o) => o.kind === 'decoded' && countOf(o.value) === undefined
      ? false
      : o.kind === 'decoded' && typeof countOf(o.value) === 'string' && countOf(o.value).startsWith('error='),
    '空载荷假成功比报错糟'
  )
}

console.log(`\n${failures === 0 ? 'EXIT=0 全部 PASS' : `EXIT=1 ${failures} 项失败`}`)
ws.close()
process.exit(failures === 0 ? 0 : 1)
