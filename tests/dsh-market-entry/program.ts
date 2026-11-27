/*
 * T-432 回归：左侧面板「插件」＝官方市场入口，判据只有一条 —— 官方市场装没装。
 *
 * 钉五件事：
 *   1. 三种写法（scope / 版本后缀 / `.git`）都算同一个包，别因为写法不同就判成「没装」；
 *   2. `id` / `name` / `packageName` 任一命中即算 —— 第三方壳清单里这几个字段谁是谁不统一；
 *   3. 别的插件不许误命中（`dsh-tool-fs`、`dsh-agent-plugins` 都不是市场）；
 *   4. 空清单 / 空字段返回 `null`，不许抛；
 *   5. 返回的 `extensionId` 是可以拿去停用/卸载的那个 id。
 */

import assert from 'node:assert/strict'

import {
  OFFICIAL_MARKET_KEYS,
  OFFICIAL_MARKET_SPEC,
  findOfficialMarket,
  isOfficialMarketId,
  officialMarketState,
  type InstalledExtensionLike
} from '../../src/renderer/src/lib/extensions/official-market'
import { orderPluginSidebarEntries } from '../../src/renderer/src/lib/extensions/sidebar-order'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('没有已装扩展：null，不抛', () => {
  assert.equal(findOfficialMarket([]), null)
})

test('已装官方市场（裸名）：命中', () => {
  const hit = findOfficialMarket([{ id: 'dshmarket', name: 'dshmarket' }])
  assert.deepEqual(hit, { extensionId: 'dshmarket', key: 'dshmarket' })
})

test('scope 写法也认（`@deepseek-ai/dshmarket@1.73.23`）', () => {
  const hit = findOfficialMarket([{ id: 'x1', packageName: '@deepseek-ai/dshmarket@1.73.23' }])
  assert.deepEqual(hit, { extensionId: 'x1', key: 'dshmarket' })
})

test('旧名 `dsh-agent-plugins-market` 也算市场在场', () => {
  const hit = findOfficialMarket([{ id: 'y2', name: 'dsh-agent-plugins-market' }])
  assert.equal(hit?.key, 'dsh-agent-plugins-market')
})

test('仓库地址写法：去 `.git` 后仍是同一个包', () => {
  const hit = findOfficialMarket([{ id: 'z3', packageName: 'https://github.com/dsh/dshmarket.git' }])
  assert.equal(hit?.extensionId, 'z3')
})

test('字段混着来，只要有一个像就行', () => {
  const installed: InstalledExtensionLike[] = [
    { id: 'dsh-tool-fs', name: 'dsh-tool-fs' },
    { id: 'ext-1', name: '随便起的中文名', packageName: 'dshmarket' }
  ]
  assert.deepEqual(findOfficialMarket(installed), { extensionId: 'ext-1', key: 'dshmarket' })
})

test('别的插件不许误命中', () => {
  assert.equal(
    findOfficialMarket([
      { id: 'dsh-tool-fs', name: 'dsh-tool-fs' },
      { id: 'dsh-agent-plugins', name: 'dsh-agent-plugins' },
      { id: 'market', name: 'market' }
    ]),
    null
  )
})

test('空字段 / 非字符串一律跳过，不当成命中', () => {
  const dirty = [
    { id: '', name: '   ', packageName: undefined },
    {} as InstalledExtensionLike
  ]
  assert.equal(findOfficialMarket(dirty), null)
})

test('常量自证：一键安装给的就是裸包名，且它在识别名单里', () => {
  assert.equal(OFFICIAL_MARKET_SPEC, 'dshmarket')
  assert.equal(OFFICIAL_MARKET_KEYS.includes(OFFICIAL_MARKET_SPEC), true)
})

// ── T-434：座位条目的 pluginId / pluginName 也用同一把尺子 ────────────────
// 市场页只画市场插件那一组，550C 那类已装插件的设置段落不许再挤进来。
test('isOfficialMarketId：座位 pluginId 认得出市场插件', () => {
  assert.equal(isOfficialMarketId('dshmarket'), true)
  assert.equal(isOfficialMarketId('@deepseek-ai/dshmarket@1.73.23'), true)
  assert.equal(isOfficialMarketId('dsh-agent-plugins-market'), true)
})

test('isOfficialMarketId：已装插件的 pluginId 不误命中', () => {
  assert.equal(isOfficialMarketId('dsh-550c-boot'), false)
  assert.equal(isOfficialMarketId('dsh-tool-fs'), false)
  assert.equal(isOfficialMarketId(undefined), false)
  assert.equal(isOfficialMarketId(''), false)
})

// ── T-467：侧栏插件项里官方市场固定排第一 ────────────────────────────────
// 老大口径「插件市场我希望排序在第一」。插件自己的 `order` 只管它自己那一段，
// 抢不走产品的首页入口位置。
test('侧栏排序：市场从中间提到最前，其余相对顺序不动', () => {
  const entries = [
    { pluginId: 'dsh-media-desk', pluginName: 'dsh-media-desk' },
    { pluginId: 'dshmarket', pluginName: 'dshmarket' },
    { pluginId: 'dsh-composer-ease', pluginName: 'dsh-composer-ease' }
  ]
  const ordered = orderPluginSidebarEntries(entries).map((e) => e.pluginId)
  assert.deepEqual(ordered, ['dshmarket', 'dsh-media-desk', 'dsh-composer-ease'])
})

test('侧栏排序：市场本来就第一时顺序不变', () => {
  const entries = [{ pluginId: 'dshmarket' }, { pluginId: 'dsh-media-desk' }]
  assert.deepEqual(
    orderPluginSidebarEntries(entries).map((e) => e.pluginId),
    ['dshmarket', 'dsh-media-desk']
  )
})

test('侧栏排序：没有市场时一条都不动（不误伤、不重排）', () => {
  const entries = [{ pluginId: 'a' }, { pluginId: 'b' }, { pluginId: 'c' }]
  assert.deepEqual(
    orderPluginSidebarEntries(entries).map((e) => e.pluginId),
    ['a', 'b', 'c']
  )
})

test('侧栏排序：pluginId 认不出时按 pluginName 认市场', () => {
  const entries = [
    { pluginId: 'random-dir-name', pluginName: 'dshmarket' },
    { pluginId: 'dsh-media-desk', pluginName: 'dsh-media-desk' }
  ]
  assert.deepEqual(
    orderPluginSidebarEntries(entries).map((e) => e.pluginId),
    ['random-dir-name', 'dsh-media-desk']
  )
})

test('侧栏排序不改原数组（调用方可能还拿着它）', () => {
  const entries = [{ pluginId: 'dsh-media-desk' }, { pluginId: 'dshmarket' }]
  orderPluginSidebarEntries(entries)
  assert.deepEqual(
    entries.map((e) => e.pluginId),
    ['dsh-media-desk', 'dshmarket']
  )
})

// ── T-488：入口三态 —— 「没装」与「装了没启用」是两件事 ──────────────────
// 现场事故：清单里有 dshmarket 但 enabled:false，组件只判 `!== null`，
// 一路落到静默兜底的自制目录页 —— 用户看到的是我们的社区市场，且没有任何启用入口。
test('三态：清单里没有 → missing', () => {
  assert.deepEqual(officialMarketState([]), { phase: 'missing' })
})

test('三态：装了且 enabled === true → enabled', () => {
  const state = officialMarketState([{ id: 'dshmarket', name: 'dshmarket', enabled: true }])
  assert.equal(state.phase, 'enabled')
  assert.equal(state.phase === 'enabled' ? state.hit.extensionId : '', 'dshmarket')
})

test('三态：装了但 enabled === false → disabled（这是本次事故的形状）', () => {
  const state = officialMarketState([{ id: 'dshmarket', name: 'dshmarket', enabled: false }])
  assert.equal(state.phase, 'disabled')
  assert.equal(state.phase === 'disabled' ? state.hit.key : '', 'dshmarket')
})

test('三态：缺 enabled 字段按未启用算（T-457 同一口径）', () => {
  assert.equal(officialMarketState([{ id: 'dshmarket' }]).phase, 'disabled')
})

test('三态：认的是命中那一条的启用状态，不是别的条目的', () => {
  const state = officialMarketState([
    { id: 'other', name: 'dsh-tool-fs', enabled: true },
    { id: 'ext-1', packageName: '@deepseek-ai/dshmarket@1.73.25', enabled: false }
  ])
  assert.equal(state.phase, 'disabled')
})

test('三态：命中项没有 id 可回查 → 不许猜成启用', () => {
  const state = officialMarketState([{ name: 'dshmarket', enabled: true }])
  assert.equal(state.phase, 'disabled')
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(error instanceof Error ? error.stack ?? error.message : error)
  }
}
console.log(failed === 0 ? `dsh-market-entry: ${tests.length}/${tests.length} 通过` : `dsh-market-entry: ${failed} 项失败`)
process.exitCode = failed === 0 ? 0 : 1
