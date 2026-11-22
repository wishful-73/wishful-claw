/*
 * T-448 / T-457 回归：`extensions.json` 的启用状态怎么判。
 *
 * 病根一（T-448）：启用状态的真相在 `<dataDir>/extensions.json`（C# 侧写的），渲染层一直按它
 * 过滤，而宿主半从来不看 —— 用户关掉的插件工具照样被收割、提示词片段照样注入、host 半路由照样注册。
 *
 * 病根二（T-457）：T-448 定成「显式 false 才算禁用，缺条目一律算启用」，结果市场侧车直接拷进
 * `extensions/` 的插件（不经过 install、没有条目）永远自动启用、座位永远占着。老大原话
 * 「未启用的插件怎么也占用了插槽，只有安装并且启用的插件才可以」。
 *
 * 钉五件事：
 *   1. **显式 `enabled: true` 才算启用**；
 *   2. 缺条目 / 空文件 / 文件不存在 / 形状不对 ⇒ **未启用**（装了不等于要用）；
 *   3. **坏 JSON 是例外**：读不出来时返回 `null`，`isExtensionEnabled` 兜底为启用 ——
 *      否则另一个进程正在 rename 写入的那一瞬会让整机插件全灭；
 *   4. `enabled: false` 与「别的字段是 true」都不算启用；
 *   5. 缓存要跟着文件戳走 —— 写者是另一个进程，用户刚点的那一下必须立刻生效。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  enabledExtensionIds,
  enabledIdsFrom,
  isExtensionEnabled,
  resetEnablementCache
} from '../../src/host/extensions/extension-enablement'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('只有显式 enabled:true 才算启用', () => {
  const enabled = enabledIdsFrom(
    JSON.stringify({
      'dsh-fs': { enabled: false, installedAt: 1 },
      dshmarket: { enabled: true },
      'dsh-todo': {}
    })
  )
  assert.deepEqual([...(enabled ?? [])], ['dshmarket'])
})

test('缺条目 / 空文件都算未启用', () => {
  assert.equal(enabledIdsFrom('{}')?.size, 0)
  assert.equal(enabledIdsFrom('')?.size, 0)
  assert.equal(enabledIdsFrom('   ')?.size, 0)
})

test('坏 JSON / 非对象 ⇒ null（读不出来，调用方按启用兜底）', () => {
  assert.equal(enabledIdsFrom('{"dsh-fs": {"enabled"'), null)
  assert.equal(enabledIdsFrom('[1,2,3]'), null)
  assert.equal(enabledIdsFrom('"dsh-fs"'), null)
  assert.equal(enabledIdsFrom('null'), null)
})

test('别的字段为 true 不算启用；BOM 也能读', () => {
  const raw = '\uFEFF' + JSON.stringify({ 'dsh-fs': { visible: true, enabled: true } })
  assert.deepEqual([...(enabledIdsFrom(raw) ?? [])], ['dsh-fs'])
  assert.equal(enabledIdsFrom(JSON.stringify({ 'dsh-fs': { visible: true } }))?.size, 0)
})

test('值不是对象（字符串/数字）不炸也不算启用', () => {
  assert.equal(enabledIdsFrom(JSON.stringify({ 'dsh-fs': 'true' }))?.size, 0)
  assert.equal(enabledIdsFrom(JSON.stringify({ 'dsh-fs': 1 }))?.size, 0)
})

test('文件不存在 ⇒ 未启用（装进磁盘不等于要用它）', () => {
  resetEnablementCache()
  const missing = join(tmpdir(), 'wc-enable-does-not-exist-xyz.json')
  assert.equal(isExtensionEnabled('dsh-fs', missing), false)
})

test('坏 JSON 落盘时按启用兜底（竞态不能让插件全灭）', () => {
  resetEnablementCache()
  const root = mkdtempSync(join(tmpdir(), 'wc-enable-broken-'))
  const path = join(root, 'extensions.json')
  try {
    writeFileSync(path, '{"dsh-fs": {"enabled": tru', 'utf8')
    assert.equal(enabledExtensionIds(path), null, '读不出来就是 null')
    assert.equal(isExtensionEnabled('dsh-fs', path), true, '兜底：还是启用')
  } finally {
    rmSync(root, { recursive: true, force: true })
    resetEnablementCache()
  }
})

test('缓存跟文件戳走：写盘后立刻生效', () => {
  resetEnablementCache()
  const root = mkdtempSync(join(tmpdir(), 'wc-enable-'))
  const path = join(root, 'extensions.json')
  try {
    writeFileSync(path, JSON.stringify({ 'dsh-fs': { enabled: true } }), 'utf8')
    assert.equal(isExtensionEnabled('dsh-fs', path), true, '先启用')

    writeFileSync(path, JSON.stringify({ 'dsh-fs': { enabled: false } }), 'utf8')
    assert.equal(isExtensionEnabled('dsh-fs', path), false, '关掉后必须立刻读到')

    writeFileSync(path, JSON.stringify({ 'dsh-fs': { enabled: true } }), 'utf8')
    assert.equal(isExtensionEnabled('dsh-fs', path), true, '再打开也要读到')
  } finally {
    rmSync(root, { recursive: true, force: true })
    resetEnablementCache()
  }
})

test('enabledExtensionIds 返回的集合可重复读（缓存不串）', () => {
  resetEnablementCache()
  const root = mkdtempSync(join(tmpdir(), 'wc-enable-cache-'))
  const path = join(root, 'extensions.json')
  try {
    writeFileSync(path, JSON.stringify({ a: { enabled: true }, b: { enabled: true } }), 'utf8')
    const first = enabledExtensionIds(path)
    const second = enabledExtensionIds(path)
    assert.deepEqual([...(first ?? [])].sort(), ['a', 'b'])
    assert.equal(first, second, '戳没变就该复用同一份')
  } finally {
    rmSync(root, { recursive: true, force: true })
    resetEnablementCache()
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

console.log(`extension-enablement: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
