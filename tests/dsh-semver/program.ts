/*
 * T-412 回归：宿主 vendor 的「装的那版满不满足插件要的范围」这一问。
 *
 * 病根是一次真踩：`collectDshPeers` 只问「目录下有 package.json 吗」，于是
 * 谁先到谁占位。dsh-fs 这一代插件要 `^0.0.1-rc.x`，市场要 `>=0.2.2-rc.3 <0.3.0-0`，
 * vendor 顶层只装得下一份 —— 结果装成 0.0.1 代，市场的 25 条 peer 一条都不满足，
 * 而「已装」判定还说齐了。所以这里钉三件事：
 *   1. satisfies 认得出 `>=0.2.2-rc.3 <0.3.0-0` 这套带 rc 的区间；
 *   2. 版本不够就得重装，不能拿「目录在」当结论；
 *   3. 撞名时选下限更高的声明（新的赢），老的装上去只会「缺导出」。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { compareVersions, floorOf, parseVersion, satisfies } from '../../src/host/extensions/dsh-semver'
import { collectDshPeers, pickDshRange } from '../../src/host/extensions/dsh-platform'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('市场那套带 rc 的区间：0.2.2 代满足，0.0.1 代不满足', () => {
  const range = '>=0.2.2-rc.3 <0.3.0-0'
  assert.equal(satisfies('0.2.2-rc.5', range), true)
  assert.equal(satisfies('0.2.2-rc.3', range), true)
  assert.equal(satisfies('0.0.1-rc.5', range), false)
  assert.equal(satisfies('0.2.1', range), false)
})

test('上界是排他的：0.3.0-0 及其预发布都在区间外', () => {
  const range = '>=0.2.2-rc.3 <0.3.0-0'
  assert.equal(satisfies('0.3.0-0', range), false)
  assert.equal(satisfies('0.3.0-rc.1', range), false)
  assert.equal(satisfies('0.3.0', range), false)
})

test('^ 与 ~ 的边界照 npm 规矩', () => {
  assert.equal(satisfies('0.0.1-rc.5', '^0.0.1-rc.1'), true)
  assert.equal(satisfies('0.0.2', '^0.0.1-rc.1'), false)
  assert.equal(satisfies('4.1.3', '^4.1.0'), true)
  assert.equal(satisfies('5.0.0', '^4.1.0'), false)
  assert.equal(satisfies('1.1.9', '~1.1.0'), true)
  assert.equal(satisfies('1.2.0', '~1.1.0'), false)
})

test('预发布排序：rc.5 > rc.3，正式版 > 同号预发布', () => {
  const a = parseVersion('0.2.2-rc.3')
  const b = parseVersion('0.2.2-rc.5')
  const c = parseVersion('0.2.2')
  assert.ok(a && b && c)
  assert.equal(compareVersions(b, a), 1)
  assert.equal(compareVersions(c, b), 1)
  assert.equal(compareVersions(a, a), 0)
})

test('带 build 元数据的版本照常解析', () => {
  const parsed = parseVersion('0.2.2-rc.5+20260101')
  assert.ok(parsed)
  assert.equal(parsed.major, 0)
  assert.deepEqual(parsed.pre, ['rc', 5])
})

test('多区间 || 按 npm 语义：任一支满足即满足', () => {
  const range =
    '^0.1.0-rc.7 || ^0.1.1-rc.2 || ^0.1.2-alpha.2 || ^0.2.0-rc.1 || ^0.2.1-alpha.3 || ^0.2.1-rc.1'
  assert.equal(satisfies('0.1.2-rc.1', range), true)
  assert.equal(satisfies('0.2.1-rc.5', range), true)
  assert.equal(satisfies('0.2.2', range), true)
  assert.equal(satisfies('0.0.9', range), false)
  assert.equal(satisfies('0.3.0', range), false)
})

test('多区间的下限取各支里最低的那个', () => {
  const floor = floorOf('^0.1.0-rc.7 || ^0.2.1-rc.1')
  const low = parseVersion('0.1.0-rc.7')
  assert.ok(floor && low)
  assert.equal(compareVersions(floor, low), 0)
})

test('范围解析不了就放行 —— 判给 npm，不在这里说「不满足」', () => {
  assert.equal(satisfies('1.2.3', 'workspace:*'), true)
  assert.equal(satisfies('1.2.3', ''), true)
})

test('下限比较：新版声明压过老版声明', () => {
  const oldFloor = floorOf('^0.0.1-rc.5')
  const newFloor = floorOf('>=0.2.2-rc.3 <0.3.0-0')
  assert.ok(oldFloor && newFloor)
  assert.equal(compareVersions(newFloor, oldFloor), 1)
})

test('撞名时 collectDshPeers 选下限更高的那条', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-peers-'))
  try {
    const oldDir = join(root, 'old-ext')
    const newDir = join(root, 'new-ext')
    mkdirSync(join(oldDir, 'node_modules', 'dsh-fs'), { recursive: true })
    mkdirSync(join(newDir, 'node_modules', 'dsh-agent-plugins-market'), { recursive: true })
    writeFileSync(
      join(oldDir, 'node_modules', 'dsh-fs', 'package.json'),
      JSON.stringify({
        name: 'dsh-fs',
        version: '0.0.1-rc.1',
        peerDependencies: { '@deepseek-ai/dsh-llm': '^0.0.1-rc.5', '@deepseek-ai/dsh-tools': '^0.0.1-rc.1' }
      }),
      'utf8'
    )
    writeFileSync(
      join(newDir, 'node_modules', 'dsh-agent-plugins-market', 'package.json'),
      JSON.stringify({
        name: 'dsh-agent-plugins-market',
        version: '0.15.3',
        peerDependencies: {
          '@deepseek-ai/dsh-llm': '>=0.2.2-rc.3 <0.3.0-0',
          '@deepseek-ai/dsh-session': '>=0.2.2-rc.3 <0.3.0-0'
        }
      }),
      'utf8'
    )

    // 顺序无关：老先新后、新先老后，都得落到 0.2.2 那条
    for (const order of [[oldDir, newDir], [newDir, oldDir]]) {
      const ranges = collectDshPeers(order)
      assert.equal(ranges['@deepseek-ai/dsh-llm'], '>=0.2.2-rc.3 <0.3.0-0')
      // 只有一个来源声明的照收，不因为撞名被吞掉
      assert.equal(ranges['@deepseek-ai/dsh-tools'], '^0.0.1-rc.1')
      assert.equal(ranges['@deepseek-ai/dsh-session'], '>=0.2.2-rc.3 <0.3.0-0')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('非 dsh 包不进清单 —— 别把 cordis/别的 peer 也装进来', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-peers-'))
  try {
    mkdirSync(join(root, 'node_modules', 'some-ext'), { recursive: true })
    writeFileSync(
      join(root, 'node_modules', 'some-ext', 'package.json'),
      JSON.stringify({
        name: 'some-ext',
        version: '1.0.0',
        peerDependencies: { react: '>=18', 'dsh-todo': '^0.0.1-rc.1' }
      }),
      'utf8'
    )
    const ranges = collectDshPeers([root])
    assert.deepEqual(Object.keys(ranges), ['dsh-todo'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('换来的范围决定 @deepseek-ai/dsh 装哪一代', () => {
  // 真实形状：老插件要 0.0.1、市场要 0.2.2，vendor 只能装一棵树 —— 装新的那代
  assert.equal(
    pickDshRange({
      '@deepseek-ai/dsh-llm': '^0.0.1-rc.5',
      '@deepseek-ai/dsh-session': '>=0.2.2-rc.3 <0.3.0-0'
    }),
    '>=0.2.2-rc.3 <0.3.0-0'
  )
  assert.equal(pickDshRange({ 'dsh-todo': '^0.0.1-rc.1' }), '^0.0.1-rc.1')
  assert.equal(pickDshRange({}), null)
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}
console.log(`\n${tests.length - failed}/${tests.length} 通过`)
process.exitCode = failed === 0 ? 0 : 1
