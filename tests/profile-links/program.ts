/*
 * T-462 回归：市场判「装没装」要的两样东西，我们补哪一样、怎么补。
 *
 * 病根：市场 `readInstalled()` 读的是 `<profile>/package.json` 的 `dependencies` 与
 * `<profile>/node_modules/<name>` 里真实存在的包。我们只在 T-438 安装投影时补门面，
 * 盘上早就在的插件从来没登记过 —— 于是市场「已安装」页空着，连「停止」都不给。
 *
 * 补登分两半，各管一件（理由见 `profile-links.ts` 头注释）：
 *   - worker（C#）写 `dependencies`；
 *   - 这里用 node 的 junction 补 `node_modules` 链接，不需要特权。
 *
 * 钉这几件事：
 *   1. `@scope/name@1.2.3` / `name@1.2.3` / 无版本 三种 spec 都解得出包名；
 *   2. 只补 `source.kind = registry` 且有 `source.spec` 的（手拷、本地开发的目录没有 spec）；
 *   3. 包目录里没有 `package.json` 就不补 —— 补了是给市场一个 broken；
 *   4. 已经有链接（含悬空）就跳过，不改写别人建的；
 *   5. 补出来的确实是链接，且指向真实包目录（这是市场 `hasDshManifest` 认的那条路）。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { packageNameOfSpec, reconcileProfileLinks } from '../../src/host/extensions/profile-links'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

/** 造一个扩展目录：`<root>/<id>/extension.json` + 可选的真实包。 */
function seedExtension(
  root: string,
  id: string,
  opts: { kind?: string; spec?: string; realPackage?: string; manifest?: boolean }
): void {
  const manifest: Record<string, unknown> = { id, name: id }
  if (opts.kind) manifest.source = { kind: opts.kind, spec: opts.spec }
  writeJson(join(root, id, 'extension.json'), manifest)
  if (opts.realPackage && opts.manifest !== false) {
    const pkgDir = join(root, id, 'node_modules', ...opts.realPackage.split('/'))
    writeJson(join(pkgDir, 'package.json'), { name: opts.realPackage, version: '1.0.0' })
  }
}

test('spec 解包名：带 scope、不带 scope、有没有版本都认', () => {
  assert.equal(packageNameOfSpec('dsh-todo@1.2.3'), 'dsh-todo')
  assert.equal(packageNameOfSpec('@linxin666/dsh-client-ui-session-id@0.4.19'), '@linxin666/dsh-client-ui-session-id')
  assert.equal(packageNameOfSpec('@linxin666/dsh-client-ui-session-id'), '@linxin666/dsh-client-ui-session-id')
  assert.equal(packageNameOfSpec('dshmarket'), 'dshmarket')
  assert.equal(packageNameOfSpec('   '), null)
})

test('registry 来源且包真在 → 补上链接，且指向包目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-links-'))
  try {
    seedExtension(root, 'dsh-todo', { kind: 'registry', spec: 'dsh-todo@1.2.3', realPackage: 'dsh-todo' })
    const result = reconcileProfileLinks(root)
    assert.deepEqual(result.linked, ['dsh-todo'])
    const linkPath = join(root, 'node_modules', 'dsh-todo')
    assert.ok(statSync(linkPath).isDirectory(), '不是目录')
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true, '不是链接')
    // 市场认的标志：链接能看到 package.json
    const manifest = JSON.parse(readFileSync(join(linkPath, 'package.json'), 'utf8')) as { name: string }
    assert.equal(manifest.name, 'dsh-todo')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('带 scope 的包落在 node_modules/@scope/name', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-links-scope-'))
  try {
    seedExtension(root, 'session-id', {
      kind: 'registry',
      spec: '@linxin666/dsh-client-ui-session-id@0.4.19',
      realPackage: '@linxin666/dsh-client-ui-session-id'
    })
    const result = reconcileProfileLinks(root)
    assert.deepEqual(result.linked, ['@linxin666/dsh-client-ui-session-id'])
    assert.ok(lstatSync(join(root, 'node_modules', '@linxin666', 'dsh-client-ui-session-id')).isSymbolicLink())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('手拷 / 本地开发（没有 source.spec）不补', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-links-manual-'))
  try {
    seedExtension(root, 'dsh-fs', {})
    seedExtension(root, 'local-dev', { kind: 'path', spec: 'local-dev' })
    const result = reconcileProfileLinks(root)
    assert.deepEqual(result.linked, [])
    assert.deepEqual(result.failed, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('包目录里没有 package.json → 不补（补了就是 broken）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-links-nopkg-'))
  try {
    seedExtension(root, 'dsh-todo', {
      kind: 'registry',
      spec: 'dsh-todo@1.2.3',
      realPackage: 'dsh-todo',
      manifest: false
    })
    const result = reconcileProfileLinks(root)
    assert.deepEqual(result.linked, [])
    assert.equal(lstatSync(root).isDirectory(), true)
    let exists = true
    try {
      lstatSync(join(root, 'node_modules', 'dsh-todo'))
    } catch {
      exists = false
    }
    assert.equal(exists, false, '不该建链接')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('已有链接就跳过，不重复建也不报错', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-links-exist-'))
  try {
    seedExtension(root, 'dsh-todo', { kind: 'registry', spec: 'dsh-todo@1.2.3', realPackage: 'dsh-todo' })
    assert.deepEqual(reconcileProfileLinks(root).linked, ['dsh-todo'])
    const again = reconcileProfileLinks(root)
    assert.deepEqual(again.linked, [])
    assert.deepEqual(again.failed, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extension.json 是坏 JSON → 跳过这一条，不抛', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-links-bad-'))
  try {
    mkdirSync(join(root, 'broken'), { recursive: true })
    writeFileSync(join(root, 'broken', 'extension.json'), '{"id": "broken",', 'utf8')
    seedExtension(root, 'dsh-todo', { kind: 'registry', spec: 'dsh-todo@1.2.3', realPackage: 'dsh-todo' })
    const result = reconcileProfileLinks(root)
    assert.deepEqual(result.linked, ['dsh-todo'])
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

console.log(`profile-links: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
