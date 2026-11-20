/*
 * T-452 回归：`/dsh-market/*` 的归属判定。
 *
 * 起因：正式包里市场一打开就报 `the catalog response carried no data`。
 * 那句话的唯一来源是「`response.ok` 为真、body 里却没有 `registry`」——
 * 即请求没到插件 handler，被静态兜底的 `index.html` 冒充成了 200 JSON。
 *
 * 旧实现把归属押在「先读一张跨进程的运行时路由表」上，表一空就直接透传。
 * 这一次把「表未命中」的兜底交给宿主（`extension-js/http` 不传 extensionId 时全局扫），
 * 但「哪些路径值得问宿主」必须收窄，否则每个静态请求都要付一次跨进程调用。
 *
 * 钉四件事：
 *   1. 连字符前缀（`dsh-market` / `dsh-composer-ease`）算插件路径，静态目录不算；
 *   2. 空表不命中任何东西 —— 由调用方决定兜底，不在这里猜；
 *   3. `exact` 认全等，`prefix` 不误伤同前缀的兄弟（`/pkg/wordsx` ≠ `/pkg/words`）；
 *   4. 坏记录（缺 id / 缺 path / 非对象）一律丢掉，不许让市场整页打不开。
 */

import assert from 'node:assert/strict'

import {
  looksLikePluginPath,
  matchPluginRoute,
  normalizePluginRoutes,
  pluginRouteMatches,
  type DshPluginRouteView
} from '../../src/renderer/src/lib/plugins/dsh-plugin-route-match'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const MARKET = '/dsh-market/registry'

function marketTable(): DshPluginRouteView[] {
  return normalizePluginRoutes([
    { extensionId: 'dshmarket', kind: 'exact', path: MARKET },
    { extensionId: 'dshmarket', kind: 'exact', path: '/dsh-market/install' },
    { extensionId: 'dshmarket', kind: 'prefix', path: '/dsh-market/assets' }
  ])
}

// ── looksLikePluginPath ──

test('looksLikePluginPath：市场目录算插件路径', () => {
  assert.equal(looksLikePluginPath(MARKET), true)
  assert.equal(looksLikePluginPath('/dsh-composer-ease/words?prefix=a'), true)
  assert.equal(looksLikePluginPath('/dsh-media-desk/status'), true)
})

test('looksLikePluginPath：静态资源一律不算（否则每个请求都要过 IPC）', () => {
  assert.equal(looksLikePluginPath('/assets/index-abc123.js'), false)
  assert.equal(looksLikePluginPath('/src/main.tsx'), false)
  assert.equal(looksLikePluginPath('/static/logo.svg'), false)
  assert.equal(looksLikePluginPath('/favicon.ico'), false)
})

test('looksLikePluginPath：空路径与根路径不误判', () => {
  assert.equal(looksLikePluginPath('/'), false)
  assert.equal(looksLikePluginPath(''), false)
})

test('looksLikePluginPath：只看第一段，后面带连字符也不算', () => {
  assert.equal(looksLikePluginPath('/assets/dsh-market.css'), false)
})

// ── 空表 ──

test('空表：matchPluginRoute 不给答案（兜底由调用方决定）', () => {
  assert.equal(matchPluginRoute([], MARKET), undefined)
  assert.equal(matchPluginRoute(normalizePluginRoutes([]), MARKET), undefined)
  assert.equal(matchPluginRoute(normalizePluginRoutes(undefined), MARKET), undefined)
})

// ── 命中 ──

test('exact 命中：市场的 registry 路由归 dshmarket', () => {
  const hit = matchPluginRoute(marketTable(), MARKET)
  assert.equal(hit?.extensionId, 'dshmarket')
  assert.equal(hit?.path, MARKET)
})

test('exact 不认「同前缀再挂一段」和查询串（查询串由调用方剥掉）', () => {
  assert.equal(matchPluginRoute(marketTable(), '/dsh-market/registry/extra'), undefined)
  assert.equal(matchPluginRoute(marketTable(), '/dsh-market/registry?cache=no-store'), undefined)
})

test('exact 优先于 prefix：/dsh-market/install 不会被 assets 前缀吃掉', () => {
  const hit = matchPluginRoute(marketTable(), '/dsh-market/install')
  assert.equal(hit?.kind, 'exact')
})

test('同类取最长：两条 prefix 命中时选更具体的那条', () => {
  const table = normalizePluginRoutes([
    { extensionId: 'a', kind: 'prefix', path: '/pkg' },
    { extensionId: 'b', kind: 'prefix', path: '/pkg/deep' }
  ])
  assert.equal(matchPluginRoute(table, '/pkg/deep/x')?.extensionId, 'b')
})

test('prefix 不误伤兄弟路径（/pkg/wordsx 不算 /pkg/words）', () => {
  const table = normalizePluginRoutes([{ extensionId: 'a', kind: 'prefix', path: '/pkg/words' }])
  // 前缀本身算命中 —— 与宿主侧 `matches()` 同口径，两边不能各说各话
  assert.equal(matchPluginRoute(table, '/pkg/words')?.extensionId, 'a')
  assert.equal(matchPluginRoute(table, '/pkg/words/1')?.extensionId, 'a')
  // 只差一个字符的兄弟路径不算，这才是不用裸 startsWith 的理由
  assert.equal(matchPluginRoute(table, '/pkg/wordsx'), undefined)
  assert.equal(matchPluginRoute(table, '/pkg/word'), undefined)
})

// ── 归一化 ──

test('先 trim 再判空：只有空白的 path 不算一条路由', () => {
  const table = normalizePluginRoutes([{ extensionId: ' dshmarket ', kind: 'exact', path: `  ${MARKET}  ` }])
  assert.deepEqual(table, [{ extensionId: 'dshmarket', kind: 'exact', path: MARKET }])
  assert.equal(normalizePluginRoutes([{ extensionId: '   ', path: '/x' }]).length, 0)
})

test('坏记录一律丢掉，不抛', () => {
  const table = normalizePluginRoutes([
    null,
    42,
    'x',
    { path: '/no-id' },
    { extensionId: 'no-path' },
    { extensionId: 'ok', path: '/ok' }
  ])
  assert.deepEqual(table, [{ extensionId: 'ok', kind: 'exact', path: '/ok' }])
})

test('未知 kind 一律按 exact（宁可少认，也不认宽）', () => {
  const table = normalizePluginRoutes([{ extensionId: 'a', kind: 'regex', path: '/x' }])
  assert.equal(table[0]?.kind, 'exact')
})

test('pluginRouteMatches 与宿主侧同口径', () => {
  assert.equal(pluginRouteMatches({ extensionId: 'a', kind: 'exact', path: '/x' }, '/x'), true)
  assert.equal(pluginRouteMatches({ extensionId: 'a', kind: 'prefix', path: '/x/' }, '/x/y'), true)
  assert.equal(pluginRouteMatches({ extensionId: 'a', kind: 'prefix', path: '/x/' }, '/xy'), false)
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
console.log(
  failed === 0
    ? `dsh-plugin-route-match: ${tests.length}/${tests.length} 通过`
    : `dsh-plugin-route-match: ${failed} 项失败`
)
process.exitCode = failed === 0 ? 0 : 1
