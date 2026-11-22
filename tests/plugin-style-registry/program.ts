// T-384 — 插件样式注入的回收契约。
//
// 钉四件事：
// 1. 同 pluginId 重复注入是**替换**，DOM 里只许留一张；
// 2. dispose 只撤自己那一张，不误伤同 id 后来的那张；
// 3. disposeAll 把该插件撤干净，且不动别的插件；
// 4. 已脱离文档的元素（isConnected=false）不重复 remove。

import assert from 'node:assert/strict'
import {
  createPluginStyleRegistry,
  hostTokenOverrides,
  PLUGIN_STYLE_ATTR,
  type PluginStyleDocument,
  type PluginStyleElement
} from '../../src/renderer/src/lib/plugins/style-registry'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

class StyleEl implements PluginStyleElement {
  attrs: Record<string, string> = {}
  textContent: string | null = null
  isConnected = false
  removeCalls = 0
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value
  }
  remove(): void {
    this.removeCalls++
    this.isConnected = false
  }
}

function makeDoc(): { doc: PluginStyleDocument; made: StyleEl[]; head: StyleEl[] } {
  const made: StyleEl[] = []
  const head: StyleEl[] = []
  return {
    made,
    head,
    doc: {
      createElement(): PluginStyleElement {
        const el = new StyleEl()
        made.push(el)
        return el
      },
      head: {
        appendChild(node: PluginStyleElement): unknown {
          const el = node as StyleEl
          el.isConnected = true
          head.push(el)
          return node
        }
      }
    }
  }
}

// ── 1. 注入生效 ─────────────────────────────────────────────────────
{
  const { doc, head } = makeDoc()
  const registry = createPluginStyleRegistry(doc)
  registry.insertStyle('probe', 'body{outline:3px solid red}')
  eq(head.length, 1, '注入后 head 里有一张 style')
  eq(head[0].attrs[PLUGIN_STYLE_ATTR], 'probe', 'style 上带 pluginId 记账')
  eq(head[0].textContent, 'body{outline:3px solid red}', 'CSS 内容原样写入')
  eq(registry.count('probe'), 1, 'count 反映一张')
}

// ── 2. 同 id 替换，不叠加 ───────────────────────────────────────────
{
  const { doc, head } = makeDoc()
  const registry = createPluginStyleRegistry(doc)
  registry.insertStyle('probe', 'a{}')
  registry.insertStyle('probe', 'b{}')
  eq(registry.count('probe'), 1, '同 id 重复注入只有一张')
  eq(head.filter((el) => el.isConnected).length, 1, '旧那张已脱离文档')
  const alive = head.find((el) => el.isConnected)!
  eq(alive.textContent, 'b{}', '留下的是新 CSS')
}

// ── 3. dispose 只撤自己那一张 ───────────────────────────────────────
{
  const { doc } = makeDoc()
  const registry = createPluginStyleRegistry(doc)
  const disposeOld = registry.insertStyle('probe', 'old{}')
  registry.insertStyle('probe', 'new{}')
  disposeOld()
  eq(registry.count('probe'), 1, '旧句柄 dispose 不影响新那张')
}

// ── 4. disposeAll 撤干净且不误伤别人 ────────────────────────────────
{
  const { doc } = makeDoc()
  const registry = createPluginStyleRegistry(doc)
  registry.insertStyle('a', 'a{}')
  registry.insertStyle('b', 'b{}')
  registry.disposeAll('a')
  eq(registry.count('a'), 0, 'a 被撤干净')
  eq(registry.count('b'), 1, 'b 不受影响')
  eq(registry.list().join(','), 'b', 'list 只剩 b')

  registry.disposeAll('a')
  eq(registry.count('a'), 0, '重复 disposeAll 是 no-op')
}

// ── 5. 已脱离文档的元素不重复 remove ────────────────────────────────
{
  const { doc, head } = makeDoc()
  const registry = createPluginStyleRegistry(doc)
  const dispose = registry.insertStyle('probe', 'x{}')
  head[0].isConnected = false // 比如宿主整块重挂过
  dispose()
  eq(head[0].removeCalls, 0, 'isConnected=false 时不再调 remove')
  eq(registry.count('probe'), 0, '但记账仍然清掉')
}

// ── 6. 参数校验 ─────────────────────────────────────────────────────
{
  const { doc } = makeDoc()
  const registry = createPluginStyleRegistry(doc)
  assert.throws(() => registry.insertStyle('', 'x{}'), /pluginId 不能为空/, '空 id 应抛错')
  assert.throws(() => registry.insertStyle('   ', 'x{}'), /pluginId 不能为空/, '空白 id 应抛错')
  checks += 2
}

// ── 7. T-458：认得出「插件改了宿主保留 token」 ────────────────────
{
  eq(hostTokenOverrides('a{color:red}').length, 0, '不写 token 的 CSS 不报')
  eq(hostTokenOverrides('var(--background)').length, 0, '只是引用 var() 不算改写')
  eq(hostTokenOverrides(':root{--background:transparent}').join(','), '--background', '改写 --background 被认出')
  eq(hostTokenOverrides(':root{--radius:0}').join(','), '--radius', '改写 --radius 被认出')
  eq(
    hostTokenOverrides(':root{--dsw-alias-background:#fff;--card:#000}').join(','),
    '--card',
    '同尾词（--dsw-alias-background）不算改写 --background'
  )
  eq(hostTokenOverrides('.x{--muted-foreground:red}').join(','), '--muted-foreground', '带后缀的 token 也要认出')
}

console.log(`plugin-style-registry: ${checks} 项检查通过`)
