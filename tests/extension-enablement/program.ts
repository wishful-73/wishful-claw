/*
 * T-448 回归：`extensions.json` 的启用状态怎么判。
 *
 * 病根：启用状态的真相在 `<dataDir>/extensions.json`（C# 侧写的），渲染层一直按它过滤，
 * 而宿主半从来不看 —— 用户关掉的插件工具照样被收割、提示词片段照样注入、host 半路由照样注册。
 *
 * 钉四件事：
 *   1. 显式 `enabled: false` ⇒ 禁用；
 *   2. **缺条目 / 文件不存在 / JSON 坏了 ⇒ 启用**（历史装的插件不在表里，不能因此全关）；
 *   3. `enabled: true` 与「别的字段是 false」都不算禁用；
 *   4. 缓存要跟着文件戳走 —— 写者是另一个进程，用户刚点的那一下必须立刻生效。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  disabledExtensionIds,
  disabledIdsFrom,
  isExtensionEnabled,
  resetEnablementCache
} from '../../src/host/extensions/extension-enablement'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('显式 enabled:false 才算禁用', () => {
  const disabled = disabledIdsFrom(
    JSON.stringify({
      'dsh-fs': { enabled: false, installedAt: 1 },
      'dshmarket': { enabled: true },
      'dsh-todo': {}
    })
  )
  assert.deepEqual([...disabled], ['dsh-fs'])
})

test('缺条目 / 空文件 / 坏 JSON 都算启用（历史插件不能被全关）', () => {
  assert.equal(disabledIdsFrom('{}').size, 0)
  assert.equal(disabledIdsFrom('').size, 0)
  assert.equal(disabledIdsFrom('{"dsh-fs": {"enabled"').size, 0)
  assert.equal(disabledIdsFrom('[1,2,3]').size, 0)
})

test('别的字段为 false 不算禁用；BOM 也能读', () => {
  const raw = '\uFEFF' + JSON.stringify({ 'dsh-fs': { visible: false, enabled: true } })
  assert.equal(disabledIdsFrom(raw).size, 0)
})

test('文件不存在 ⇒ 一切启用', () => {
  resetEnablementCache()
  const missing = join(tmpdir(), 'wc-enable-does-not-exist-xyz.json')
  assert.equal(isExtensionEnabled('dsh-fs', missing), true)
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

test('对象形状不对（数组 / 字符串）不炸也不误判', () => {
  assert.equal(disabledIdsFrom('"dsh-fs"').size, 0)
  assert.equal(disabledIdsFrom('null').size, 0)
  assert.equal(disabledIdsFrom(JSON.stringify({ 'dsh-fs': 'false' })).size, 0)
})

test('disabledExtensionIds 返回的集合可重复读（缓存不串）', () => {
  resetEnablementCache()
  const root = mkdtempSync(join(tmpdir(), 'wc-enable-cache-'))
  const path = join(root, 'extensions.json')
  try {
    writeFileSync(path, JSON.stringify({ a: { enabled: false }, b: { enabled: false } }), 'utf8')
    const first = disabledExtensionIds(path)
    const second = disabledExtensionIds(path)
    assert.deepEqual([...first].sort(), ['a', 'b'])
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
