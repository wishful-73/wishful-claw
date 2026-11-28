/**
 * 差分块表（`.blockmap`）—— S-364 的生成端。
 *
 * ## 这份东西是干什么的
 *
 * 让 2.0.7 → 2.0.8 这种升级只下载「变了的块」，而不是 37 MB 全量。
 * 生成端把安装包切成块、给每块算 checksum，客户端拿旧包重算一遍、只请求缺的块。
 *
 * ## 算法契约：两端必须逐字节一致
 *
 * 这份文件与 `src/tauri/src/updater/blockmap.rs` 是同一份算法的两个实现。
 * **任何一边改了参数，升级链就静默退化**（客户端认不出旧块 → 全部当「缺失」→
 * 下满全量，功能看起来正常、只是没省流量）。所以：
 *
 * | 参数 | 值 | 改动影响 |
 * |---|---|---|
 * | 窗口 `WINDOW` | 48 字节 | 切点位置全变 |
 * | 最小块 | 8 KiB | 小于它的切点被忽略 |
 * | 平均块 | 16 KiB（掩码 `0x3FFF`） | 块密度 |
 * | 最大块 | 32 KiB | 超过必切 |
 * | 表种子 | `0x9E3779B9` | 哈希分布全变 |
 * | 每块 checksum | SHA-256 → base64 | 比对依据 |
 *
 * `tests/blockmap/program.ts` 钉住这些值与「局部性」，`blockmap.rs` 的单测
 * 用同一组期望值断言 —— 两边各跑一遍，对不上就红。
 *
 * ## 为什么不用 electron-builder 那套 Rabin
 *
 * 切壳时 `electron-builder` 连同 `app-builder-lib` 一起删了，`buildBlockMap` 本体
 * 已不在树里。而且那个实现依赖它自己的 Rabin 随机表 —— 复刻它**没有收益**：
 * 本仓两端都是自己写，契约只需自洽。容器格式（`version:"2"` + `checksums[]` +
 * `sizes[]`）沿用它，是因为形状是既成事实、运维和官网都认得，换格式要多写一堆解释。
 *
 * 用 buzhash 而不是 Rabin：u32 滚动异或，两端都容易写对，不会因为溢出语义
 * （JS 的 `>>>0` vs Rust 的 `wrapping_*`）产生细微分歧。
 */

import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

/** 滚动窗口字节数。**不能是 32 的倍数** —— 那样 `rotate(v, 48 % 32)` 会退化成恒等。 */
export const WINDOW = 48

/** 最小块：小于它的切点一律不收，否则退化成一地碎块（块表比包还大）。 */
export const MIN_BLOCK = 8 * 1024

/** 平均块：决定切点密度，掩码就是 `平均 - 1`。 */
export const AVG_BLOCK = 16 * 1024

/** 最大块：到这个尺寸强制切，保证块表体积有上界。 */
export const MAX_BLOCK = 32 * 1024

/** 每块 checksum 的摘要算法。改它等于改格式。 */
export const CHECKSUM_ALGORITHM = 'sha256'

const MASK = AVG_BLOCK - 1
const TABLE_SEED = 0x9e3779b9
const OUT_SHIFT = WINDOW % 32

/** 32 位循环左移。JS 没有内建，且必须显式 `>>> 0` —— 否则结果是负数。 */
function rotate(value, shift) {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0
}

/**
 * buzhash 的 256 项随机表。
 *
 * 用固定种子的 xorshift32 **确定性生成**，而不是把 256 个常量抄在代码里：
 * Rust 那边用同样的种子和运算顺序(re)生成，两边不必同步维护一张表 —— 同步表
 * 是最容易「改一边忘一边」的地方，而错了不报错、只是不省流量。
 */
export function createTable() {
  const table = new Uint32Array(256)
  let x = TABLE_SEED >>> 0
  for (let i = 0; i < 256; i++) {
    x = (x ^ (x << 13)) >>> 0
    x = (x ^ (x >>> 17)) >>> 0
    x = (x ^ (x << 5)) >>> 0
    table[i] = x >>> 0
  }
  return table
}

/**
 * 内容定义分块：返回每块的字节数，按顺序，总和等于输入长度。
 *
 * 切点由**内容**决定（最近 48 字节的滚动哈希命中掩码），所以压缩流里某处改动
 * 只会影响它附近 —— 后面的字节会重新对齐到同样的切点，这正是差分能省流量的前提。
 * 固定块大小做不到这一点：改一个字节，后面全部错位，等于全量。
 */
export function splitSizes(buffer, table = createTable()) {
  const sizes = []
  const total = buffer.length
  let start = 0
  let hash = 0

  for (let i = 0; i < total; i++) {
    hash = rotate(hash, 1) ^ table[buffer[i]]
    hash >>>= 0

    // 只有窗口**属于当前块**才把它移出。跨块边界仍参与哈希会让重置后的
    // hash 带上上一块的残留，切点分布就毁了。
    const outgoing = i - WINDOW
    if (outgoing >= start) {
      hash ^= rotate(table[buffer[outgoing]], OUT_SHIFT)
      hash >>>= 0
    }

    const size = i - start + 1
    if (size >= MAX_BLOCK || (size >= MIN_BLOCK && (hash & MASK) === 0)) {
      sizes.push(size)
      start = i + 1
      hash = 0
    }
  }

  // 尾块可以小于 MIN_BLOCK —— 文件末尾没有「再等等」的余地。
  if (start < total) {
    sizes.push(total - start)
  }

  return sizes
}

/** 单块 checksum。两端都用 base64 文本，避免二进制在 JSON 里走十六进制、白长一倍。 */
export function blockChecksum(chunk) {
  return createHash(CHECKSUM_ALGORITHM).update(chunk).digest('base64')
}

/**
 * 组装块表对象（**未压缩**）。容器形状照 electron-builder 的 `version:"2"`。
 *
 * `name` 固定写 `file`：那是 electron-builder 的约定，客户端按 `files[0]` 取，
 * 名字本身不参与比对。写真实文件名反而会让「同名不同版」的块表看起来该混用。
 */
export function buildBlockMap(buffer, name = 'file') {
  const sizes = splitSizes(buffer)
  const checksums = []
  let offset = 0

  for (const size of sizes) {
    checksums.push(blockChecksum(buffer.subarray(offset, offset + size)))
    offset += size
  }

  return {
    version: '2',
    files: [{ name, offset: 0, checksums, sizes }]
  }
}

/** 直接产可发布的字节：块表 JSON → gzip。官网只需原样丢进下载目录。 */
export function renderBlockMap(buffer, name = 'file') {
  const json = JSON.stringify(buildBlockMap(buffer, name))
  return gzipSync(Buffer.from(json, 'utf8'))
}
