/**
 * 手写 MessagePack 编解码 + 帧常量。
 *
 * 拆自 `main.mjs`（T-239，超 500 行）。**纯函数，不碰 stdout / stdin** ——
 * 让它能单独测、也让它和读循环解耦。
 *
 * 手写而不引 `@msgpack/msgpack`：sidecar 要打进单文件 bundle，少一个依赖就少
 * 一处动态 require 风险。这里只支持桥用到的类型（nil / bool / 整数 / 字符串 /
 * 数组 / map / 二进制），够用且完全可控。
 */

// ── 常量 ────────────────────────────────────────────────────

const FRAME_HEADER_BYTES = 4
const MAX_FRAME_BYTES = 64 * 1024 * 1024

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

export { FRAME_HEADER_BYTES, MAX_FRAME_BYTES, encode, decode }
