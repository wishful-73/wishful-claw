/*
 * T-487 回归：dsh 运行时的「代际」必须按**整台机器**的 peer 合集算，不能按「谁先装载」。
 *
 * 病根：`prepareDshHostFor(dir)` 只把当前要 import 的那一个扩展交给 `collectDshPeers([dir])`，
 * 于是先跑的那个插件定了这一代。实测：正式包上 `dshmarket@1.80.0`（floor `0.2.1-rc.1`）先跑，
 * 整台机器停在 `0.2.1-rc.5`；dev 上先跑的是新一代插件（floor `0.2.2-rc.3`），是 `0.2.2-rc.5`。
 *
 * 钉两件事：
 *   1. 单目录（旧行为）会选出低的那个 —— 这是对照，证明「只喂一个」确实是错的口径；
 *   2. 多目录合集选出最高的那个 —— 修完之后 `prepareDshHostFor` 走的就是这条。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import {
  PINNED_DSH_VERSION,
  chooseDshInstallSpec,
  collectDshPeers,
  ensureProfileRootConfig,
  pickDshRange
} from '../../src/host/extensions/dsh-platform'
import {
  HOST_REQUIRED_VENDOR_PACKAGES,
  inspectVendorTree,
  missingVendorDeps
} from '../../src/host/extensions/dsh-vendor-tree'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

/** 造一个扩展目录，`peers` 写进它的 `package.json`。 */
function makeExtension(root: string, id: string, peers: Record<string, string>): string {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', peerDependencies: peers }), 'utf8')
  return dir
}

/** 市场（`dshmarket@1.80.0`）的 peer 原文，正式包就是被它定的代。 */
const MARKET_PEER = {
  '@deepseek-ai/dsh-settings':
    '^0.1.0-rc.7 || ^0.1.1-rc.2 || ^0.1.2-alpha.2 || ^0.2.0-rc.1 || ^0.2.1-alpha.3 || ^0.2.1-rc.1'
}

/** 新一代插件（如 `dsh-agent-plugins-market@0.15.3`）的 peer 原文。 */
const MODERN_PEER = { '@deepseek-ai/dsh-session': '>=0.2.2-rc.3 <0.3.0-0' }

/** 壁纸引擎的 peer 原文 —— 老大看到的那句「DeepSeek Harness 0.1.5-rc.1+」就是它。 */
const WALLPAPER_PEER = { '@deepseek-ai/dsh-client-ui-slots': '>=0.1.5-rc.1' }

test('对照：只喂市场一个目录 ⇒ 选出 0.2.1 那一代（正式包的病）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-platform-'))
  try {
    const market = makeExtension(root, 'dshmarket', MARKET_PEER)
    const range = pickDshRange(collectDshPeers([market]))
    assert.ok(range, '应当选出一个范围')
    assert.match(range as string, /0\.2\.1/, `选中的应当是 0.2.1 那一代，实际 ${String(range)}`)
    assert.doesNotMatch(range as string, /0\.2\.2/, '只喂一个目录时不该看到 0.2.2')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('修完：三个目录的合集 ⇒ 选出 0.2.2 那一代（全机最高要求）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-platform-'))
  try {
    const dirs = [
      makeExtension(root, 'dshmarket', MARKET_PEER),
      makeExtension(root, 'dsh-agent-plugins-market', MODERN_PEER),
      makeExtension(root, 'dsh-plugin-wallpaper-engine', WALLPAPER_PEER)
    ]
    const range = pickDshRange(collectDshPeers(dirs))
    assert.equal(range, '>=0.2.2-rc.3 <0.3.0-0', `合集必须选最高 floor，实际 ${String(range)}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('合集取的是「同名包下限更高那个」，不同包名各留各的', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-platform-'))
  try {
    const dirs = [
      makeExtension(root, 'a', { '@deepseek-ai/dsh-session': '^0.2.1-rc.1' }),
      makeExtension(root, 'b', { '@deepseek-ai/dsh-session': '>=0.2.2-rc.3 <0.3.0-0' }),
      makeExtension(root, 'c', { '@deepseek-ai/dsh-client-ui-slots': '>=0.1.5-rc.1' })
    ]
    const ranges = collectDshPeers(dirs)
    assert.equal(ranges['@deepseek-ai/dsh-session'], '>=0.2.2-rc.3 <0.3.0-0', '同名包留高的')
    assert.equal(ranges['@deepseek-ai/dsh-client-ui-slots'], '>=0.1.5-rc.1', '不同包名不该被吞掉')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('没有 dsh peer ⇒ 空对象（不该硬塞一个范围）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-platform-'))
  try {
    const dir = makeExtension(root, 'plain', { lodash: '^4.0.0' })
    assert.deepEqual(collectDshPeers([dir]), {})
    assert.equal(pickDshRange({}), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// T-499 刀 2：根配置 `cordis.yml` 必须存在，否则官方 `Include` 读盘即抛
// （`config file not found`），Loader 树立不起来。
test('profile 根配置：目录空时补一份空数组，重复调用不改内容', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-profile-'))
  try {
    const file = ensureProfileRootConfig(root)
    assert.equal(basename(file), 'cordis.yml', '文件名必须与官方 PROFILE_ROOT_FILENAME 一致')
    assert.equal(readFileSync(file, 'utf8'), '[]\n', '内容必须是顶层空数组')

    // 用户/插件往里写过东西时一律不动：这是「确保存在」，不是「重置」。
    writeFileSync(file, '- id: user\n  name: some-plugin\n', 'utf8')
    ensureProfileRootConfig(root)
    assert.match(readFileSync(file, 'utf8'), /some-plugin/, '已存在的根配置不该被覆盖')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// T-545：vendor 树的「完整性」判据 —— 「已装好」和「真的完整」是两件事。
//
// 现场（2026-12-01，另一台机器）：所有插件出口全 404，因为 dsh 运行时是**半棵树**，
// 而 `installedVersion()` 只看聚合包自己的 `package.json`，判它已装好、永不重试、
// 也不再报错 —— 只能手工删目录。这组用例专门钉住「清单在、依赖缺」这个形状。

/** 造一棵 vendor 树：`present` 里的包落地，其余只写聚合包清单。 */
function makeVendorTree(
  root: string,
  deps: string[],
  present: string[],
  version = '0.2.2-rc.5'
): string {
  const modules = join(root, 'node_modules')
  const meta = join(modules, '@deepseek-ai', 'dsh')
  mkdirSync(meta, { recursive: true })
  writeFileSync(
    join(meta, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh',
      version,
      dependencies: Object.fromEntries(deps.map((dep) => [dep, '*']))
    }),
    'utf8'
  )
  for (const name of present) {
    const dir = join(modules, ...name.split('/'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }), 'utf8')
  }
  return modules
}

test('vendor 树完整 ⇒ 一个也不缺', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-vendor-'))
  try {
    const deps = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-llm', 'yocto-queue']
    assert.deepEqual(missingVendorDeps(makeVendorTree(root, deps, deps)), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('半棵树：清单在、依赖全缺 ⇒ 全算缺（现场就是这种）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-vendor-'))
  try {
    const deps = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-llm', 'yocto-queue']
    const missing = missingVendorDeps(makeVendorTree(root, deps, []))
    assert.deepEqual([...missing].sort(), [...deps].sort(), '依赖一个没落地时，每个直接依赖都该报缺')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('只缺一个也算不完整（不许「差不多就行」）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-vendor-'))
  try {
    const deps = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-llm']
    const missing = missingVendorDeps(makeVendorTree(root, deps, deps.slice(1)))
    assert.deepEqual(missing, ['@deepseek-ai/dsh-session'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('聚合包清单不在 / 没有 dependencies ⇒ 空数组（视为完整，由 installedVersion 判没装）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-vendor-'))
  try {
    assert.deepEqual(missingVendorDeps(join(root, 'node_modules')), [], '目录不存在时不该报缺')

    const meta = join(root, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(meta, { recursive: true })
    writeFileSync(join(meta, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }), 'utf8')
    assert.deepEqual(missingVendorDeps(join(root, 'node_modules')), [], '没有 dependencies 就没有可查的对象')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** 市场 1.88.8 的 peer 原文：多了一支 `^0.3.0-alpha.1`。 */
const MARKET_RANGE_188 =
  '^0.1.0-rc.7 || ^0.1.1-rc.2 || ^0.1.2-alpha.2 || ^0.2.0-rc.1 || ^0.2.1-alpha.3 || ^0.2.1-rc.1 || ^0.2.2-rc.1 || ^0.2.3-alpha.1 || ^0.3.0-alpha.1'

// 2026-12-22 现场：旧一代 dsh（0.1.x）自己的依赖清单里没有 dsh-host-webserver，
// 只看聚合包依赖会判「完整」，于是旧树永不升级，市场启动报缺一堆包。
test('旧代聚合包缺宿主必用新包 ⇒ 判为代际缺口，安装目标对齐验证代', () => {
  const root = mkdtempSync(join(tmpdir(), 'wc-dsh-vendor-'))
  try {
    const deps = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-llm']
    const modules = makeVendorTree(root, deps, deps, '0.1.2')
    const inspected = inspectVendorTree(modules, HOST_REQUIRED_VENDOR_PACKAGES)
    assert.ok(
      inspected.missing.includes('@deepseek-ai/dsh-host-webserver'),
      '宿主必用包不在顶层时应当报缺'
    )
    assert.ok(
      inspected.undeclared.includes('@deepseek-ai/dsh-host-webserver'),
      '缺的包不在已装清单里 ⇒ 属于代际缺口'
    )

    const marketRange = '^0.1.0-rc.7 || ^0.2.1-rc.1'
    const pinned = `@deepseek-ai/dsh@${PINNED_DSH_VERSION}`
    assert.equal(
      chooseDshInstallSpec('0.1.2', marketRange, false, inspected.undeclared),
      pinned,
      '代际缺口不能钉在 0.1.2 原地重装，要装验证代'
    )
    assert.equal(
      chooseDshInstallSpec('0.2.1-rc.5', marketRange, false, ['@deepseek-ai/dsh-host-webserver']),
      pinned,
      '验证代缺包也要原位重装验证代，不能跳去 npm 自动挑的新版'
    )
    assert.equal(
      chooseDshInstallSpec('0.2.1-rc.5', marketRange, false, []),
      pinned,
      '仅半棵树（缺的包在清单里）原地重装同一代'
    )
    assert.equal(chooseDshInstallSpec('0.2.1-rc.5', marketRange, true, []), null, '完整验证代不动')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// 2026-12-22 新装现场：市场 1.88.8 的 peer 允许到 ^0.3.0-alpha.1，npm 直接装会按 Node engines
// 挑到 0.2.3-alpha.1（app-boot 导入了 cordis-plugin-loader 没有的 EntryValidationError）或 0.3.0-rc.4。
test('首次安装 / npm 挑到未验证代 ⇒ 钉回验证代；范围不允许才交给 npm', () => {
  const pinned = `@deepseek-ai/dsh@${PINNED_DSH_VERSION}`
  assert.equal(chooseDshInstallSpec(null, MARKET_RANGE_188, false, []), pinned, '首次安装钉验证代')
  assert.equal(
    chooseDshInstallSpec('0.2.3-alpha.1', MARKET_RANGE_188, true, []),
    pinned,
    '已装坏 alpha 且完整，也要拉回验证代'
  )
  assert.equal(
    chooseDshInstallSpec('0.3.0-rc.4', MARKET_RANGE_188, true, []),
    pinned,
    '未验证的新代也拉回验证代'
  )
  const narrow = '>=0.2.2-rc.3 <0.3.0-0'
  assert.equal(
    chooseDshInstallSpec(null, narrow, false, []),
    `@deepseek-ai/dsh@${narrow}`,
    '范围不接受验证代时不能硬装'
  )
  assert.equal(
    chooseDshInstallSpec('0.2.2-rc.5', narrow, true, []),
    null,
    '范围不接受验证代时，已装满足且完整的不动'
  )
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

console.log(`dsh-platform: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
