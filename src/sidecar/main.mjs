/**
 * sidecar 进程入口（T-150 步骤 1 + 步骤 3 骨架）。
 *
 * ## 它是什么
 *
 * 壳 fork 出来的 Node 子进程，承载**渠道运行时**（飞书/微信/钉钉的长连接）。
 * 现在这一步只落地协议层 + 最小 dispatch 骨架；真正的 `ChannelManager`
 * 接线属于步骤 3，但桥必须先跑通，否则后面都是在猜。
 *
 * ## 通信协议（与 `src/tauri/src/sidecar.rs` 严格对应）
 *
 * ```
 * 帧 = [4 字节大端 u32 长度][MessagePack payload]
 *
 * 握手   壳 → 我    { kind: "hello", token }
 *        我 → 壳    { kind: "ready", pid }
 *
 * 壳请我干活
 *        壳 → 我    { kind: "invoke", id, method, params }
 *        我 → 壳    { kind: "invoke-result", id, ok, result | error }
 *
 * 我请壳转给 worker
 *        我 → 壳    { kind: "call", id, method, params }
 *        壳 → 我    { kind: "call-result", id, ok, result | error }
 *
 * 我主动推事件
 *        我 → 壳    { kind: "event", name, payload }
 * ```
 *
 * ## 三条硬约束（搞错任何一条都会让桥看起来「卡住」）
 *
 * 1. **stdout 只能写帧**。任何日志都必须走 stderr —— 一次 `console.log`
 *    就能让帧头错位，之后所有回包都解不出来，且报错发生在很远的地方。
 *    本文件里所有诊断都用 `log()`，它写 stderr。
 * 2. **两个方向的请求 id 空间独立**。我发给壳的 `call` 用 `callSeq`，
 *    壳发给我的 `invoke` 用它自己的 id —— 各存各的 pending 表。
 * 3. **读循环不能 await 长任务**。收到 invoke 立刻 spawn 处理并 continue，
 *    否则一个慢请求（扫码登录要等人）会把后面所有帧堵死。
 *
 * ## 退出语义
 *
 * stdin 关闭（壳退出）⇒ 自己退出。不试图重连 —— 重连由壳负责，
 * 双头重连必然打架（壳重启一个新进程，旧的还在抢同一个渠道账号）。
 */

import { createHash } from 'node:crypto'

// ── 常量 ────────────────────────────────────────────────────

const FRAME_HEADER_BYTES = 4
const MAX_FRAME_BYTES = 64 * 1024 * 1024

// ── 日志：只能走 stderr ─────────────────────────────────────

/**
 * 所有诊断输出。
 *
 * 为什么不用 console.log：stdout 是帧流，写进去就是协议污染。
 * 这里显式绑 stderr，让「手滑用 console.log」变成显眼的错误（vs 静默损坏）。
 *
 * **前缀不要写 `[sidecar]`**：壳的 `spawn_stderr_pump` 已经把每行加上
 * `[sidecar] ` 再落日志，自己再加一层会变成 `[sidecar] [sidecar] xxx`。
 */
function log(message) {
  process.stderr.write(`${message}\n`)
}

// ── 帧读写 ──────────────────────────────────────────────────

/** 待回包的请求：id → {resolve, reject, timer, method} */
const pending = new Map()

let callSeq = 1

/**
 * 发一个帧给壳。
 *
 * 注意：`process.stdout.write` 在管道上可能返回 false（背压），
 * 但 Node 会自己缓冲，不需要我们等 drain —— 只要不在同一个 tick 里写几 MB
 * 就没问题。渠道消息体都很小（文本 + 少量图片引用），这里按简单写法处理。
 */
function writeFrame(payload) {
  const body = encode(payload)
  if (body.length > MAX_FRAME_BYTES) {
    throw new Error(`帧过大：${body.length} 字节`)
  }
  const header = Buffer.alloc(FRAME_HEADER_BYTES)
  header.writeUInt32BE(body.length, 0)
  process.stdout.write(Buffer.concat([header, body]))
}

/** 请壳转发一个 worker 请求。 */
function callWorker(method, params = {}, timeoutMs = 200_000) {
  const id = callSeq++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`worker 请求超时（${timeoutMs}ms）: ${method}`))
    }, timeoutMs)

    pending.set(id, { resolve, reject, timer, method })

    try {
      writeFrame({ kind: 'call', id, method, params })
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    }
  })
}

/** 推事件给壳。 */
function emitEvent(name, payload) {
  writeFrame({ kind: 'event', name, payload })
}

// ── MessagePack 编解码 ──────────────────────────────────────
//
// 手写最小实现而不是引 @msgpack/msgpack：sidecar 将来要打进单文件 bundle，
// 少一个依赖就少一处动态 require 风险。这里只支持桥用到的类型
// （nil / bool / 整数 / 字符串 / 数组 / map / 二进制），够用且完全可控。

function encode(value) {
  const chunks = []
  encodeInto(value, chunks)
  return Buffer.concat(chunks)
}

function encodeInto(value, chunks) {
  if (value === null || value === undefined) {
    chunks.push(Buffer.from([0xc0]))
    return
  }

  const type = typeof value

  if (type === 'boolean') {
    chunks.push(Buffer.from([value ? 0xc3 : 0xc2]))
    return
  }

  if (type === 'number') {
    if (!Number.isFinite(value)) {
      chunks.push(Buffer.from([0xc0]))
      return
    }
    if (Number.isInteger(value) && value >= 0 && value < 128) {
      chunks.push(Buffer.from([value]))
      return
    }
    if (Number.isInteger(value) && value >= -32 && value < 0) {
      chunks.push(Buffer.from([0x100 + value]))
      return
    }
    if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) {
      const buffer = Buffer.alloc(5)
      buffer[0] = 0xce
      buffer.writeUInt32BE(value, 1)
      chunks.push(buffer)
      return
    }
    if (Number.isInteger(value) && value < 0 && value >= -0x80000000) {
      const buffer = Buffer.alloc(5)
      buffer[0] = 0xd2
      buffer.writeInt32BE(value, 1)
      chunks.push(buffer)
      return
    }
    const buffer = Buffer.alloc(9)
    buffer[0] = 0xcb
    buffer.writeDoubleBE(value, 1)
    chunks.push(buffer)
    return
  }

  if (type === 'string') {
    const body = Buffer.from(value, 'utf8')
    const length = body.length
    if (length < 32) {
      chunks.push(Buffer.from([0xa0 | length]))
    } else if (length < 256) {
      chunks.push(Buffer.from([0xd9, length]))
    } else if (length < 65536) {
      const head = Buffer.alloc(3)
      head[0] = 0xda
      head.writeUInt16BE(length, 1)
      chunks.push(head)
    } else {
      const head = Buffer.alloc(5)
      head[0] = 0xdb
      head.writeUInt32BE(length, 1)
      chunks.push(head)
    }
    chunks.push(body)
    return
  }

  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const body = Buffer.from(value)
    const length = body.length
    if (length < 256) {
      chunks.push(Buffer.from([0xc4, length]))
    } else if (length < 65536) {
      const head = Buffer.alloc(3)
      head[0] = 0xc5
      head.writeUInt16BE(length, 1)
      chunks.push(head)
    } else {
      const head = Buffer.alloc(5)
      head[0] = 0xc6
      head.writeUInt32BE(length, 1)
      chunks.push(head)
    }
    chunks.push(body)
    return
  }

  if (Array.isArray(value)) {
    const length = value.length
    if (length < 16) {
      chunks.push(Buffer.from([0x90 | length]))
    } else if (length < 65536) {
      const head = Buffer.alloc(3)
      head[0] = 0xdc
      head.writeUInt16BE(length, 1)
      chunks.push(head)
    } else {
      const head = Buffer.alloc(5)
      head[0] = 0xdd
      head.writeUInt32BE(length, 1)
      chunks.push(head)
    }
    for (const item of value) encodeInto(item, chunks)
    return
  }

  if (type === 'object') {
    const keys = Object.keys(value)
    const length = keys.length
    if (length < 16) {
      chunks.push(Buffer.from([0x80 | length]))
    } else if (length < 65536) {
      const head = Buffer.alloc(3)
      head[0] = 0xde
      head.writeUInt16BE(length, 1)
      chunks.push(head)
    } else {
      const head = Buffer.alloc(5)
      head[0] = 0xdf
      head.writeUInt32BE(length, 1)
      chunks.push(head)
    }
    for (const key of keys) {
      encodeInto(key, chunks)
      encodeInto(value[key], chunks)
    }
    return
  }

  throw new Error(`不支持的 MessagePack 类型：${type}`)
}

/** 解码一个 MessagePack 值，返回 [value, nextOffset]。 */
function decode(buffer, offset = 0) {
  const byte = buffer[offset]

  // positive fixint
  if (byte <= 0x7f) return [byte, offset + 1]
  // negative fixint
  if (byte >= 0xe0) return [byte - 0x100, offset + 1]

  // nil
  if (byte === 0xc0) return [null, offset + 1]
  // bool
  if (byte === 0xc2) return [false, offset + 1]
  if (byte === 0xc3) return [true, offset + 1]

  // uint8/16/32/64
  if (byte === 0xcc) return [buffer[offset + 1], offset + 2]
  if (byte === 0xcd) return [buffer.readUInt16BE(offset + 1), offset + 3]
  if (byte === 0xce) return [buffer.readUInt32BE(offset + 1), offset + 5]
  if (byte === 0xcf) {
    // JS 数字精度只到 2^53，够用（id 不会那么大）
    return [Number(buffer.readBigUInt64BE(offset + 1)), offset + 9]
  }

  // int8/16/32/64
  if (byte === 0xd0) return [buffer.readInt8(offset + 1), offset + 2]
  if (byte === 0xd1) return [buffer.readInt16BE(offset + 1), offset + 3]
  if (byte === 0xd2) return [buffer.readInt32BE(offset + 1), offset + 5]
  if (byte === 0xd3) return [Number(buffer.readBigInt64BE(offset + 1)), offset + 9]

  // float32/64
  if (byte === 0xca) return [buffer.readFloatBE(offset + 1), offset + 5]
  if (byte === 0xcb) return [buffer.readDoubleBE(offset + 1), offset + 9]

  // fixstr
  if (byte >= 0xa0 && byte <= 0xbf) {
    const length = byte & 0x1f
    return [buffer.toString('utf8', offset + 1, offset + 1 + length), offset + 1 + length]
  }
  // str8/16/32
  if (byte === 0xd9) {
    const length = buffer[offset + 1]
    return [buffer.toString('utf8', offset + 2, offset + 2 + length), offset + 2 + length]
  }
  if (byte === 0xda) {
    const length = buffer.readUInt16BE(offset + 1)
    return [buffer.toString('utf8', offset + 3, offset + 3 + length), offset + 3 + length]
  }
  if (byte === 0xdb) {
    const length = buffer.readUInt32BE(offset + 1)
    return [buffer.toString('utf8', offset + 5, offset + 5 + length), offset + 5 + length]
  }

  // bin8/16/32
  if (byte === 0xc4) {
    const length = buffer[offset + 1]
    return [buffer.subarray(offset + 2, offset + 2 + length), offset + 2 + length]
  }
  if (byte === 0xc5) {
    const length = buffer.readUInt16BE(offset + 1)
    return [buffer.subarray(offset + 3, offset + 3 + length), offset + 3 + length]
  }
  if (byte === 0xc6) {
    const length = buffer.readUInt32BE(offset + 1)
    return [buffer.subarray(offset + 5, offset + 5 + length), offset + 5 + length]
  }

  // fixarray
  if (byte >= 0x90 && byte <= 0x9f) {
    const length = byte & 0x0f
    return decodeArray(buffer, offset + 1, length)
  }
  // array16/32
  if (byte === 0xdc) {
    const length = buffer.readUInt16BE(offset + 1)
    return decodeArray(buffer, offset + 3, length)
  }
  if (byte === 0xdd) {
    const length = buffer.readUInt32BE(offset + 1)
    return decodeArray(buffer, offset + 5, length)
  }

  // fixmap
  if (byte >= 0x80 && byte <= 0x8f) {
    const length = byte & 0x0f
    return decodeMap(buffer, offset + 1, length)
  }
  // map16/32
  if (byte === 0xde) {
    const length = buffer.readUInt16BE(offset + 1)
    return decodeMap(buffer, offset + 3, length)
  }
  if (byte === 0xdf) {
    const length = buffer.readUInt32BE(offset + 1)
    return decodeMap(buffer, offset + 5, length)
  }

  throw new Error(`不支持的 MessagePack 前缀：0x${byte.toString(16)}`)
}

function decodeArray(buffer, offset, length) {
  const out = new Array(length)
  let cursor = offset
  for (let i = 0; i < length; i++) {
    const [item, next] = decode(buffer, cursor)
    out[i] = item
    cursor = next
  }
  return [out, cursor]
}

function decodeMap(buffer, offset, length) {
  const out = {}
  let cursor = offset
  for (let i = 0; i < length; i++) {
    const [key, afterKey] = decode(buffer, cursor)
    const [value, afterValue] = decode(buffer, afterKey)
    out[String(key)] = value
    cursor = afterValue
  }
  return [out, cursor]
}

// ── 运行时状态 ──────────────────────────────────────────────

const startedAt = Date.now()

/** 已「启动」的渠道：id → { startedAt, type }。步骤 3 会换成真的 ChannelManager。 */
const runningChannels = new Map()

/**
 * `invoke` 的处理表。
 *
 * 现在只有骨架方法 —— 真正的渠道实现（`ChannelManager.startPlugin` 等）
 * 属于步骤 3。**但骨架必须先能应答**：桥跑通之后才能确认「壳调 sidecar」
 * 这条链是好的，否则调真实现时出错分不清是桥的问题还是渠道的问题。
 */
const handlers = {
  /** 健康检查：证明桥是活的。 */
  'sidecar/ping': async () => ({ ok: true, pid: process.pid, uptimeMs: Date.now() - startedAt }),

  /** 桥自检：让 sidecar 反过来经壳转发一个 worker 请求。 */
  'sidecar/worker-echo': async (params) => {
    const method = params?.method || 'worker/ping'
    const result = await callWorker(method, params?.params ?? {})
    return { ok: true, forwarded: method, result }
  },

  /** 运行时状态。 */
  'sidecar/status': async () => ({
    ok: true,
    pid: process.pid,
    uptimeMs: Date.now() - startedAt,
    channels: [...runningChannels.entries()].map(([id, info]) => ({ id, ...info }))
  }),

  /** `plugin:start` 的骨架：现在只登记，不做真连接。 */
  'plugin/start': async (params) => {
    const id = params?.id
    if (!id) return { success: false, error: '缺 id' }
    if (runningChannels.has(id)) {
      return { success: true, already: true }
    }
    runningChannels.set(id, { startedAt: Date.now(), type: params?.type ?? 'unknown' })
    log(`渠道登记启动 id=${id} type=${params?.type ?? 'unknown'}`)
    return { success: true }
  },

  /** `plugin:stop` 的骨架。 */
  'plugin/stop': async (params) => {
    const id = params?.id
    if (!id) return { success: false, error: '缺 id' }
    runningChannels.delete(id)
    return { success: true }
  },

  /** `plugin:status` 的骨架：有登记就 running，否则 stopped。 */
  'plugin/status': async (params) => {
    const id = params?.id
    return runningChannels.has(id) ? 'running' : 'stopped'
  }
}

async function handleInvoke(message) {
  const id = message.id
  const method = message.method
  const params = message.params ?? {}

  const handler = handlers[method]
  if (!handler) {
    writeFrame({
      kind: 'invoke-result',
      id,
      ok: false,
      error: `sidecar 未实现方法: ${method}`
    })
    return
  }

  try {
    const result = await handler(params)
    writeFrame({ kind: 'invoke-result', id, ok: true, result })
  } catch (error) {
    log(`invoke ${method} 失败: ${error?.stack ?? error}`)
    writeFrame({
      kind: 'invoke-result',
      id,
      ok: false,
      error: error?.message ? String(error.message) : String(error)
    })
  }
}

// ── 读循环 ──────────────────────────────────────────────────

let handshaken = false

/**
 * 累积缓冲区。
 *
 * 一条帧可能被拆成多个 TCP/管道 chunk 到达，也可能多条帧挤在一个 chunk 里。
 * 不缓冲就会出现「帧头读到一半」这种极难复现的解析错误。
 */
let incoming = Buffer.alloc(0)

function onData(chunk) {
  incoming = incoming.length === 0 ? chunk : Buffer.concat([incoming, chunk])

  while (incoming.length >= FRAME_HEADER_BYTES) {
    const length = incoming.readUInt32BE(0)
    if (length === 0 || length > MAX_FRAME_BYTES) {
      log(`帧长度非法：${length}，协议已错位，退出`)
      process.exit(3)
    }
    if (incoming.length < FRAME_HEADER_BYTES + length) {
      return // 帧还没收全，等下一个 chunk
    }

    const body = incoming.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length)
    incoming = incoming.subarray(FRAME_HEADER_BYTES + length)

    let message
    try {
      ;[message] = decode(Buffer.from(body))
    } catch (error) {
      log(`MessagePack 解码失败，协议已错位，退出: ${error.message}`)
      process.exit(4)
    }

    onMessage(message)
  }
}

function onMessage(message) {
  if (!message || typeof message !== 'object') {
    log('收到非 map 帧，已忽略')
    return
  }

  switch (message.kind) {
    case 'hello': {
      handshaken = true
      writeFrame({ kind: 'ready', pid: process.pid })
      log(`握手完成，pid=${process.pid}`)
      break
    }

    case 'call-result': {
      const id = message.id
      const entry = pending.get(id)
      if (!entry) {
        log(`call-result id=${id} 没有等待者（可能已超时）`)
        break
      }
      pending.delete(id)
      clearTimeout(entry.timer)
      if (message.ok) {
        entry.resolve(message.result)
      } else {
        entry.reject(new Error(message.error || 'worker 转发失败'))
      }
      break
    }

    case 'invoke': {
      if (!handshaken) {
        log('握手前收到 invoke，已拒绝')
        break
      }
      // 关键：不 await。慢请求（扫码登录要等人）不能堵住读循环。
      handleInvoke(message).catch((error) => {
        log(`handleInvoke 抛出未捕获异常: ${error?.stack ?? error}`)
      })
      break
    }

    default:
      log(`未知帧 kind=${message.kind}，已忽略`)
  }
}

// ── 启动 ────────────────────────────────────────────────────

log(`sidecar 启动，pid=${process.pid}，node=${process.version}`)

process.stdin.on('data', onData)
process.stdin.on('end', () => {
  log('stdin 已关闭（壳退出），sidecar 随之退出')
  process.exit(0)
})
process.stdin.on('error', (error) => {
  log(`stdin 错误: ${error.message}`)
  process.exit(5)
})

// 未捕获异常不能让进程静默挂掉 —— 至少留下栈
process.on('uncaughtException', (error) => {
  log(`未捕获异常: ${error?.stack ?? error}`)
})
process.on('unhandledRejection', (reason) => {
  log(`未处理 rejection: ${reason?.stack ?? reason}`)
})

// 导出给测试用（直接 import 这个模块时不启动 stdin 监听）
export { encode, decode, FRAME_HEADER_BYTES, MAX_FRAME_BYTES }
