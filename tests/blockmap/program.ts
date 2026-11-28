/*
 * 差分块表（`.blockmap`）回归：S-364 的生成端 + S-365 的契约锚点。
 *
 * 这份测试的真正职责不是「函数能跑」，是**锁住两端算法**：
 * `scripts/lib/blockmap.mjs` 与 `src/tauri/src/updater/blockmap.rs` 是同一套
 * 分块算法的两个实现，任何一边漂了，升级链都**不会报错** —— 客户端认不出旧块，
 * 静静退化成全量下载。用户看到「下载中」，我们看到的是一切正常。
 *
 * 所以钉三层：
 *   1. 常量（窗口/最小/平均/最大/摘要算法）—— 改了就是改格式；
 *   2. 表与滚动哈希的前几个值 —— Rust 单测用同一组常量断言；
 *   3. fixture（256 KiB 确定性数据）的分块结果摘要 —— 两边跑同一个文件，
 *      摘要对不上就红。fixture 本体与期望值在 `src/tauri/src/updater/testdata/`。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

import {
  AVG_BLOCK,
  CHECKSUM_ALGORITHM,
  MAX_BLOCK,
  MIN_BLOCK,
  WINDOW,
  blockChecksum,
  buildBlockMap,
  createTable,
  renderBlockMap,
  splitSizes
} from '../../scripts/lib/blockmap.mjs'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

function ok(condition: boolean, message: string): void {
  checks++
  assert.ok(condition, message)
}

// 测试都从仓库根跑（`npm run test:blockmap`），不用 `import.meta.url` ——
// esbuild 把测试打成 CJS 时那个 URL 会失效。
const TESTDATA = join(process.cwd(), 'src', 'tauri', 'src', 'updater', 'testdata')
const fixture = readFileSync(join(TESTDATA, 'blockmap-fixture.bin'))
const expected = JSON.parse(readFileSync(join(TESTDATA, 'blockmap-fixture.json'), 'utf8')) as {
  bytes: number
  blocks: number
  sizesDigest: string
  checksumsDigest: string
  firstSizes: number[]
  lastSize: number
  fixtureSha256: string
}

/** 把一串数字压成一个摘要，避免测试里写 12 行数组、改一个数就要改三处。 */
function digestOf(values: Array<number | string>): string {
  return createHash('sha256').update(values.join(',')).digest('hex')
}

// ── 1. 常量：改了就等于改格式 ────────────────────────────────────────
eq(WINDOW, 48, '窗口 48 字节（不能是 32 的倍数，否则循环左移退化）')
eq(MIN_BLOCK, 8 * 1024, '最小块 8 KiB')
eq(AVG_BLOCK, 16 * 1024, '平均块 16 KiB')
eq(MAX_BLOCK, 32 * 1024, '最大块 32 KiB')
eq(CHECKSUM_ALGORITHM, 'sha256', '每块摘要用 SHA-256')

// ── 2. 表与滚动哈希：Rust 侧用同一组值断言 ───────────────────────────
const table = createTable()
const TABLE_FIRST_8 = [0x510c4619, 0xe02e553e, 0x7bb98f3a, 0x0183a8b5, 0xe6336d1f, 0xf989d237, 0xba2529d0, 0xfcfbedbf]
for (let i = 0; i < TABLE_FIRST_8.length; i++) {
  eq(table[i], TABLE_FIRST_8[i] >>> 0, `随机表第 ${i} 项与 Rust 侧一致`)
}

ok(createTable().every((value, index) => value === table[index]), '表是确定性的')
ok(table.length === 256, '表共 256 项')

// 滚动哈希样本：按字节 0..255 顺序喂入，第 16/64/128/256 步的值。
// Rust 单测复现同一段并断言同样的四个常量 —— 这里对不上，说明 rotate 或
// 移出窗口的时机变了（切点会整体漂移，但测试不会以「报错」的形式告诉你）。
{
  const rotate = (value: number, shift: number) =>
    ((value << shift) | (value >>> (32 - shift))) >>> 0
  const outShift = WINDOW % 32
  let hash = 0
  const samples: Record<number, number> = {}

  for (let i = 0; i < 256; i++) {
    hash = (rotate(hash, 1) ^ table[i]) >>> 0
    const outgoing = i - WINDOW
    if (outgoing >= 0) hash = (hash ^ rotate(table[outgoing], outShift)) >>> 0
    if (i === 15 || i === 63 || i === 127 || i === 255) samples[i + 1] = hash
  }

  eq(samples[16], 0x6d0dd08d, '滚动哈希第 16 字节')
  eq(samples[64], 0xbbb1720b, '滚动哈希第 64 字节')
  eq(samples[128], 0xa6ebf6ea, '滚动哈希第 128 字节')
  eq(samples[256], 0x29ca06a8, '滚动哈希第 256 字节')
}

// ── 3. fixture：分块结果整体摘要 ─────────────────────────────────────
{
  eq(fixture.length, expected.bytes, 'fixture 长度')
  eq(createHash('sha256').update(fixture).digest('hex'), expected.fixtureSha256, 'fixture 本体没被改过')

  const sizes = splitSizes(fixture)
  eq(sizes.length, expected.blocks, 'fixture 的块数')
  eq(digestOf(sizes), expected.sizesDigest, 'fixture 的分块序列（Rust 侧必须算出同一串）')
  eq(sizes.slice(0, 12).join(','), expected.firstSizes.join(','), '前 12 块逐个对得上')
  eq(sizes[sizes.length - 1], expected.lastSize, '尾块大小')

  const blockMap = buildBlockMap(fixture)
  eq(digestOf(blockMap.files[0].checksums), expected.checksumsDigest, 'fixture 的 checksum 序列')
}

// ── 4. 分块的基本性质 ───────────────────────────────────────────────
{
  const sizes = splitSizes(fixture)
  const total = sizes.reduce((sum, size) => sum + size, 0)
  eq(total, fixture.length, '块大小之和等于文件长度（不允许漏字节）')
  ok(
    sizes.every((size) => size <= MAX_BLOCK),
    '每块都不超过最大块'
  )
  ok(
    sizes.slice(0, -1).every((size) => size >= MIN_BLOCK),
    '除尾块外都不小于最小块'
  )
  eq(
    splitSizes(fixture).join(','),
    sizes.join(','),
    '同一输入两次分块结果相同（无随机源）'
  )
}

// ── 5. 局部性：这才是差分的价值所在 ─────────────────────────────────
// 改一处，切点必须在它后面重新对齐；否则「块」等于固定切片，升级照样全量。
{
  const mutated = Buffer.from(fixture)
  const at = Math.floor(fixture.length * 0.5)
  for (let i = 0; i < 16 * 1024 && at + i < mutated.length; i++) {
    mutated[at + i] = (i * 97 + 13) & 0xff
  }

  const before = buildBlockMap(fixture).files[0]
  const after = buildBlockMap(mutated).files[0]
  const reusable = new Set(before.checksums)
  let reusedBytes = 0
  after.checksums.forEach((checksum, index) => {
    if (reusable.has(checksum)) reusedBytes += after.sizes[index]!
  })

  const ratio = reusedBytes / mutated.length
  ok(ratio > 0.7, `改了 16 KiB 后仍能复用 70% 以上的字节（实测 ${(ratio * 100).toFixed(1)}%）`)
}

// ── 6. 容器形状与 checksum ──────────────────────────────────────────
{
  const blockMap = buildBlockMap(fixture)
  eq(blockMap.version, '2', '沿用 electron-builder 的 version:"2"')
  eq(blockMap.files.length, 1, '单文件容器')
  eq(blockMap.files[0]!.name, 'file', '块表项名固定为 file')
  eq(blockMap.files[0]!.offset, 0, 'offset 恒为 0（整包一块表）')
  eq(
    blockMap.files[0]!.checksums.length,
    blockMap.files[0]!.sizes.length,
    'checksums 与 sizes 一一对应'
  )

  // checksum 必须能独立重算：客户端拿到块的第一件事就是重新算一遍再比。
  const first = fixture.subarray(0, blockMap.files[0]!.sizes[0]!)
  eq(blockChecksum(first), blockMap.files[0]!.checksums[0]!, '首块 checksum 可独立复算')
  eq(blockChecksum(first).length, 44, 'SHA-256 base64 是 44 字符')

  // 名称参数只影响 label，不影响分块。
  const named = buildBlockMap(fixture, 'WishfulClaw-2.0.8-x64-setup.exe')
  eq(named.files[0]!.name, 'WishfulClaw-2.0.8-x64-setup.exe', 'name 可按调用方指定')
  eq(digestOf(named.files[0]!.sizes), digestOf(blockMap.files[0]!.sizes), 'name 不影响分块')
}

// ── 7. gzip 产物能解回同一份块表 ────────────────────────────────────
{
  const compressed = renderBlockMap(fixture)
  ok(compressed[0] === 0x1f && compressed[1] === 0x8b, '产物是 gzip（魔数 1f 8b）')
  const decoded = JSON.parse(gunzipSync(compressed).toString('utf8')) as ReturnType<typeof buildBlockMap>
  eq(decoded.version, '2', '解压后 version 一致')
  eq(digestOf(decoded.files[0]!.sizes), expected.sizesDigest, '解压后分块序列一致')
  ok(compressed.length < 200 * 1024, `256 KiB 数据的块表压到 200 KiB 内（实测 ${compressed.length} B）`)
}

// ── 8. 边界 ─────────────────────────────────────────────────────────
{
  eq(splitSizes(Buffer.alloc(0)).length, 0, '空文件没有块')
  eq(splitSizes(Buffer.alloc(1)).join(','), '1', '单字节是一个尾块')
  eq(splitSizes(Buffer.alloc(MIN_BLOCK)).join(','), String(MIN_BLOCK), '恰好最小块时不切')
  eq(splitSizes(Buffer.alloc(MAX_BLOCK)).join(','), String(MAX_BLOCK), '恰好最大块时切一刀')
  eq(
    splitSizes(Buffer.alloc(MAX_BLOCK + 1)).join(','),
    `${MAX_BLOCK},1`,
    '超过最大块时留一个 1 字节尾块'
  )

  const empty = buildBlockMap(Buffer.alloc(0))
  eq(empty.files[0]!.checksums.length, 0, '空文件产空块表，不抛错')
}

console.log(`blockmap: ${checks} 项通过`)
