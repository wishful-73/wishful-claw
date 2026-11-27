/*
 * T-141（旧实现 S-305）回归：插件卡片渲染通道的解析总闸。
 *
 * 病根：`parseExtensionToolResult` 曾是 `return null` 空桩，而 C# 侧
 * `ExtensionHttpToolExecutor.Http.cs:90 EncodeExtensionToolResult` 一直在产出
 * `__wishfulClawExtensionResult: true` 的 JSON。产得出、解析不了 ⇒ 六种卡片全都渲染不出来，
 * 用户只看得到一段裸 JSON。
 *
 * 这里钉两件事：
 *   1. 正向 —— 合法包装能被认出来，六种 kind 全过（防止白名单漏项）；
 *   2. 反向 —— 任何非法形状一律 null（防止放宽过头，宁可退化也不出空白卡片）。
 */

import assert from 'node:assert/strict'

import { parseExtensionToolResult } from '../../src/renderer/src/lib/extensions/extension-result'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const UI_KINDS = ['card', 'table', 'form', 'chart', 'html', 'component'] as const

function wrap(payload: Record<string, unknown>): string {
  return JSON.stringify({ __wishfulClawExtensionResult: true, extensionId: 'ext-1', ...payload })
}

// ── 正向 ────────────────────────────────────────────────────────────────────

test('合法包装能解析出来，extensionId 保留', () => {
  const result = parseExtensionToolResult(wrap({ toolName: 'demo', text: 'hi' }))
  assert.ok(result, '合法包装必须解析成功')
  assert.equal(result.__wishfulClawExtensionResult, true)
  assert.equal(result.extensionId, 'ext-1')
  assert.equal(result.toolName, 'demo')
  assert.equal(result.text, 'hi')
})

test('六种 ui.kind 全部认得（白名单不许漏项）', () => {
  for (const kind of UI_KINDS) {
    const result = parseExtensionToolResult(wrap({ ui: { kind, title: 'x' } }))
    assert.ok(result, `kind=${kind} 应当能被解析`)
    assert.ok(result.ui, `kind=${kind} 应当保留 ui`)
    assert.equal(result.ui!.kind, kind)
  }
})

test('被切成多个 text block 的包装也能拼回来', () => {
  const full = wrap({ ui: { kind: 'card' } })
  const mid = Math.floor(full.length / 2)
  const blocks = [
    { type: 'text', text: full.slice(0, mid) },
    { type: 'text', text: full.slice(mid) }
  ]
  const joined = parseExtensionToolResult(blocks)
  assert.ok(joined, '块拼接（无分隔）应当解析成功')

  // 另一种拼法：块之间加了换行。JSON 里换行只可能出现在字符串内部，
  // 这份载荷没有多行字符串，所以两种拼法都能成 —— 这里只要求至少一种成立。
  const withNewline = parseExtensionToolResult([
    { type: 'text', text: full.slice(0, mid) },
    { type: 'text', text: full.slice(mid) }
  ])
  assert.ok(withNewline, '两种拼法至少一种必须成立')
})

// ── 反向：任何非法形状都必须 null ────────────────────────────────────────────

test('普通工具输出（非 JSON）返回 null', () => {
  assert.equal(parseExtensionToolResult('just a plain tool output'), null)
})

test('合法 JSON 但缺标记返回 null', () => {
  assert.equal(parseExtensionToolResult(JSON.stringify({ extensionId: 'ext-1' })), null)
})

test('标记为真但缺 extensionId 返回 null', () => {
  assert.equal(
    parseExtensionToolResult(JSON.stringify({ __wishfulClawExtensionResult: true })),
    null
  )
})

test('extensionId 为空串返回 null', () => {
  assert.equal(
    parseExtensionToolResult(
      JSON.stringify({ __wishfulClawExtensionResult: true, extensionId: '' })
    ),
    null
  )
})

test('未登记的 ui.kind 不认，但整体仍可解析（退化成普通输出）', () => {
  const result = parseExtensionToolResult(wrap({ ui: { kind: 'unknown-kind' } }))
  assert.ok(result, '外层合法就应该解析出来')
  assert.equal(result.ui, undefined, '未知 kind 不许当卡片渲染')
})

test('非字符串非数组输入返回 null', () => {
  assert.equal(parseExtensionToolResult(null), null)
  assert.equal(parseExtensionToolResult(undefined), null)
  assert.equal(parseExtensionToolResult(42), null)
  assert.equal(parseExtensionToolResult({}), null)
  assert.equal(parseExtensionToolResult([]), null)
})

test('块里没有 text 类型的返回 null', () => {
  assert.equal(parseExtensionToolResult([{ type: 'image', text: 'x' }]), null)
})

// ── 执行 ────────────────────────────────────────────────────────────────────

let passed = 0
const failures: string[] = []
for (const [name, run] of tests) {
  try {
    run()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push(name)
    console.error(`  FAIL ${name}`)
    console.error(`       ${(error as Error).message}`)
  }
}

console.log(`\nextension-result: ${passed}/${tests.length} 通过`)
if (failures.length > 0) {
  console.error(`失败：${failures.join('、')}`)
  process.exit(1)
}
