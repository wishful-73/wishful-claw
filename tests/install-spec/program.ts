/*
 * T-389 刀 1 回归：安装 spec 的判定与拒绝理由。
 *
 * 这一层一旦判错，后果是「面板显示能装、安装器装到别处」或者「把 URL 当包名发去 registry」，
 * 两条都要等真机装完才发现。所以判定规则全部钉在单测里：
 *   1. 四种形态都要认出来，且认对（registry / path / git / tarball）；
 *   2. 该拒的要拒，理由一句话说清（空 / 相对路径 / 非 git 非 tarball 的 URL / 非法包名 / 空版本）；
 *   3. 同一份 spec 的目录 id 必须稳定，且不同 spec 不能撞成同一个。
 */

import assert from 'node:assert/strict'

import {
  InvalidInstallSpecError,
  extensionIdForSpec,
  parseInstallSpec
} from '../../src/host/extensions/install-spec'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

function reject(raw: string): InvalidInstallSpecError {
  try {
    parseInstallSpec(raw)
  } catch (error) {
    assert.ok(error instanceof InvalidInstallSpecError, `应当抛 InvalidInstallSpecError，实得 ${String(error)}`)
    return error
  }
  throw new Error(`本应拒绝，却接受了：${raw}`)
}

test('空串被拒', () => {
  assert.equal(reject('').reason, '不能为空')
  assert.equal(reject('   ').reason, '不能为空')
})

test('registry 包名：带与不带版本', () => {
  const plain = parseInstallSpec('dsh-todo')
  assert.deepEqual(plain, { kind: 'registry', spec: 'dsh-todo', name: 'dsh-todo' })
  const ranged = parseInstallSpec('dsh-todo@0.2.0')
  assert.deepEqual(ranged, { kind: 'registry', spec: 'dsh-todo@0.2.0', name: 'dsh-todo', range: '0.2.0' })
})

test('registry：scope 包与范围', () => {
  const scoped = parseInstallSpec('@deepseek-ai/dsh-tool-todo@^0.2.0')
  assert.equal(scoped.kind, 'registry')
  assert.equal(scoped.kind === 'registry' ? scoped.name : '', '@deepseek-ai/dsh-tool-todo')
  assert.equal(scoped.kind === 'registry' ? scoped.range : '', '^0.2.0')
})

test('registry：空版本被拒', () => {
  assert.equal(reject('dsh-todo@').reason, '`@` 后面不能没有版本')
})

test('registry：非法包名被拒（大写 / 空格 / 前导点）', () => {
  assert.match(reject('Dsh-Todo').reason, /不是 registry 能接受的包名/)
  assert.match(reject('dsh todo').reason, /不是 registry 能接受的包名/)
  assert.match(reject('.hidden').reason, /不是 registry 能接受的包名/)
})

test('本地绝对目录 → path', () => {
  const win = parseInstallSpec('D:\\claw\\some-plugin')
  assert.equal(win.kind, 'path')
  assert.equal(win.kind === 'path' ? win.path : '', 'D:\\claw\\some-plugin')
})

test('file:/link: 前缀按路径处理', () => {
  const spec = parseInstallSpec('file:D:\\claw\\some-plugin')
  assert.equal(spec.kind, 'path')
})

test('相对路径被拒', () => {
  assert.equal(reject('./plugin').reason, '本地路径必须是绝对路径')
  assert.equal(reject('../plugin').reason, '本地路径必须是绝对路径')
  assert.equal(reject('file:./plugin').reason, '本地路径必须是绝对路径')
})

test('本地 tarball → tarball', () => {
  const spec = parseInstallSpec('D:\\claw\\pkg\\thing-1.0.0.tgz')
  assert.equal(spec.kind, 'tarball')
  assert.equal(spec.kind === 'tarball' ? spec.path : '', 'D:\\claw\\pkg\\thing-1.0.0.tgz')
})

test('GitHub 简写 → git，宿主是 github.com', () => {
  const spec = parseInstallSpec('github:Li-Evan/BloomTutor')
  assert.equal(spec.kind, 'git')
  assert.equal(spec.kind === 'git' ? spec.host : '', 'github.com')
})

test('托管站 URL → git', () => {
  const spec = parseInstallSpec('https://github.com/ddy-007/dsh-client-resume-button')
  assert.equal(spec.kind, 'git')
  assert.equal(spec.kind === 'git' ? spec.host : '', 'github.com')
})

test('git+https / git@host: 两种写法 → git', () => {
  const plus = parseInstallSpec('git+https://gitlab.com/o/r.git')
  assert.equal(plus.kind === 'git' ? plus.host : '', 'gitlab.com')
  const scp = parseInstallSpec('git@github.com:o/r.git')
  assert.equal(scp.kind, 'git')
  assert.equal(scp.kind === 'git' ? scp.host : '', 'github.com')
})

test('HTTP tarball → tarball，带 host', () => {
  const spec = parseInstallSpec('https://example.com/a/b/thing-1.0.0.tgz')
  assert.equal(spec.kind, 'tarball')
  assert.equal(spec.kind === 'tarball' ? spec.host : '', 'example.com')
})

test('既不是 git 也不是 tarball 的 URL 被拒', () => {
  assert.equal(reject('https://example.com/foo').reason, 'URL 必须指向 git 仓库或 tarball')
})

test('目录 id：同一 spec 稳定', () => {
  const a = extensionIdForSpec(parseInstallSpec('dsh-todo'))
  const b = extensionIdForSpec(parseInstallSpec('  dsh-todo  '))
  assert.equal(a, 'dsh-todo')
  assert.equal(a, b)
})

test('目录 id：scope 包折平，不产生斜杠', () => {
  const id = extensionIdForSpec(parseInstallSpec('@deepseek-ai/dsh-tool-todo'))
  assert.equal(id, 'deepseek-ai-dsh-tool-todo')
  assert.ok(!id.includes('/'))
})

test('目录 id：git / tarball / path 三种来源', () => {
  assert.equal(extensionIdForSpec(parseInstallSpec('github:Li-Evan/BloomTutor')), 'li-evan-bloomtutor')
  assert.equal(
    extensionIdForSpec(parseInstallSpec('https://github.com/ddy-007/dsh-client-resume-button')),
    'ddy-007-dsh-client-resume-button'
  )
  // tarball 的 id 是从文件名剥掉扩展名得来的，点保留（不是危险字符），原文可追。
  assert.equal(extensionIdForSpec(parseInstallSpec('D:\\claw\\pkg\\thing-1.0.0.tgz')), 'thing-1.0.0')
  assert.equal(extensionIdForSpec(parseInstallSpec('D:\\claw\\some-plugin')), 'some-plugin')
})

test('目录 id：不同 spec 各归各的', () => {
  // 四种来源必须四个 id：scope 前缀保留（`@scope/pkg` → `scope-pkg`），
  // 仓库 owner 参与（`github:o/r` → `o-r`）。折平只在同一包名的写法差异之间发生。
  const ids = new Set(
    [
      'dsh-todo',
      '@scope/dsh-todo',
      'github:o/dsh-todo',
      'github:x/dsh-todo'
    ].map((raw) => extensionIdForSpec(parseInstallSpec(raw)))
  )
  assert.equal(ids.size, 4, `四个来源应当是四个 id，实得 ${[...ids].join(', ')}`)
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

console.log(`install-spec: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
