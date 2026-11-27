/*
 * 发版清单（`latest.yml`）回归：S-362 / S-364 的产物一侧。
 *
 * 钉四件事：
 *   1. 形状与 `electron-builder` 一致（`files[0]` + 顶层 `path`/`sha512` 都在）；
 *   2. 缩进正好是壳侧解析器期望的两级 —— 清单变了字面、Rust 那边读不到，是
 *      「发布成功、用户端永远没更新」这种最难发现的故障；
 *   3. 缺 `sha512` / 非正数 `size` 直接抛错，不产半份清单；
 *   4. 文件名带空格之类要加引号，否则 YAML 读出来是半个名字。
 */

import assert from 'node:assert/strict'

import { renderLatestManifest } from '../../scripts/lib/latest-manifest.mjs'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

function ok(condition: boolean, message: string): void {
  checks++
  assert.ok(condition, message)
}

const SHA = `${'A'.repeat(86)}==`

const base = {
  version: '2.0.7',
  url: 'WishfulClaw-2.0.7-x64-setup.exe',
  sha512: SHA,
  size: 132_456_789,
  releaseDate: '2026-11-27T11:00:00.000Z'
}

// ── 1. 形状 ──────────────────────────────────────────────────────────
const text = renderLatestManifest(base)
const lines = text.split('\n')

eq(lines[0], 'version: 2.0.7', '第一行是版本号')
eq(lines[1], 'files:', '第二行进 files 块')
eq(lines[2], '  - url: WishfulClaw-2.0.7-x64-setup.exe', '列表项按 2 空格缩进')
eq(lines[3], `    sha512: ${SHA}`, '项内字段按 4 空格缩进')
eq(lines[4], '    size: 132456789', 'size 是裸数字，不加引号')
ok(lines.includes('path: WishfulClaw-2.0.7-x64-setup.exe'), '顶层 path 与 files[0] 同值')
ok(lines.includes(`sha512: ${SHA}`), '顶层 sha512 与 files[0] 同值')
eq(lines[lines.length - 1], '', '文件以换行结尾')

// ── 2. 缩进与键形 —— 壳侧解析器的判据 ────────────────────────────────
//
// `src/tauri/src/updater/manifest.rs` 只认「缩进 > 0 且在 `files:` 之后」的行，
// 列表项必须由 `-` 开头。这条断言是两侧的公共契约。
const inFiles = text.slice(text.indexOf('files:\n') + 'files:\n'.length, text.indexOf('path:'))
ok(inFiles.startsWith('  - '), 'files 块第一行就是列表项')
for (const line of inFiles.split('\n').filter((l) => l.trim() !== '')) {
  ok(/^ {2}- |^ {4}\S/.test(line), `files 块每行只有两种合法缩进：${JSON.stringify(line)}`)
}

// ── 3. 必填校验：坏输入宁可不产清单 ──────────────────────────────────
function throws(run: () => unknown, message: string): void {
  checks++
  assert.throws(run, message)
}

throws(() => renderLatestManifest({ ...base, version: '' }), '缺版本号要抛错')
throws(() => renderLatestManifest({ ...base, url: '' }), '缺下载地址要抛错')
throws(() => renderLatestManifest({ ...base, sha512: '' }), '缺 sha512 要抛错')
throws(() => renderLatestManifest({ ...base, size: 0 }), 'size 为 0 要抛错')
throws(() => renderLatestManifest({ ...base, size: Number.NaN }), 'size 非数字要抛错')

// ── 4. 引号规则 ──────────────────────────────────────────────────────
const quoted = renderLatestManifest({ ...base, url: 'my installer.exe' })
ok(
  quoted.includes('  - url: "my installer.exe"'),
  '带空格的文件名要加引号，否则 YAML 会截断'
)
ok(!text.includes('"'), '普通文件名不加多余引号')

// `#` / `:` 在裸值里会被当成注释或键值分隔符。
const colon = renderLatestManifest({ ...base, version: '2.0.7:beta' })
ok(colon.includes('version: "2.0.7:beta"'), '含冒号的值要加引号')

// ── 5. 可选更新说明 ──────────────────────────────────────────────────
const withNotes = renderLatestManifest({ ...base, releaseNotesFile: 'release-notes-2.0.7.md' })
ok(
  withNotes.includes('releaseNotesFile: release-notes-2.0.7.md'),
  '说明文件按原样写进清单'
)
// 8 行内容 + 1 个末尾空串（结尾换行）。
eq(lines.length, 9, '不带说明时是 8 行内容 + 结尾换行')

console.log(`latest-manifest: ${checks} 项检查通过`)
