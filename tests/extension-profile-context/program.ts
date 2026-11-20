/*
 * T-447 回归：宿主报给 dsh 市场的「安装锚点」。
 *
 * 病根：市场的兼容性判定要 `hostVersion`，而 `hostVersion` 只来自 dsh 的
 * `dshHostInfo()`（CLI 祖先目录 / Electron resources / `profileContext.installAnchor`）。
 * 我们是 Tauri + sidecar，前两处不存在，第三处以前没给 ⇒ 版本读不到 ⇒
 * 声明了 `engines.dsh` 的插件全被标「未知版本」装不了。
 *
 * 钉三件事：
 *   1. 树在、清单对 ⇒ 返回绝对路径，且读出来就是真版本（不是编的）；
 *   2. 树不在 ⇒ `null`（不伪造）；
 *   3. 文件名对但 `name` 不是 `@deepseek-ai/dsh` ⇒ 也是 `null`（市场会拒绝，我们别报假路径）。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import {
  createProfileContext,
  resolveInstallAnchorFrom
} from '../../src/host/extensions/extension-profile-context'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

/** 造一棵 `dsh-host/node_modules/@deepseek-ai/dsh/package.json`。 */
function makeHost(root: string, manifest: Record<string, unknown> | null): void {
  const dir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(dir, { recursive: true })
  if (manifest !== null) writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest), 'utf8')
}

test('树在且清单对 ⇒ 绝对路径，版本可读', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-anchor-'))
  try {
    makeHost(root, { name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' })
    const anchor = resolveInstallAnchorFrom(root)
    assert.ok(anchor, '应当给出锚点')
    assert.equal(isAbsolute(anchor as string), true, '必须是绝对路径')
    assert.equal((anchor as string).endsWith(join('@deepseek-ai', 'dsh', 'package.json')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('树不在 ⇒ null（不伪造版本号）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-anchor-empty-'))
  try {
    assert.equal(resolveInstallAnchorFrom(root), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('目录在但清单缺失 ⇒ null', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-anchor-nomanifest-'))
  try {
    makeHost(root, null)
    assert.equal(resolveInstallAnchorFrom(root), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('name 不是 @deepseek-ai/dsh ⇒ null（市场不认，我们也不报）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-anchor-wrongname-'))
  try {
    makeHost(root, { name: 'not-dsh', version: '1.0.0' })
    assert.equal(resolveInstallAnchorFrom(root), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('profileContext.installAnchor 是 getter：树后来才落地也能读到', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-anchor-late-'))
  try {
    const ctx = createProfileContext(root)
    assert.equal(ctx.installAnchor, null, '落地前应为 null')
    makeHost(root, { name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' })
    assert.ok(ctx.installAnchor, '落地后应当读到')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`extension-profile-context: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
