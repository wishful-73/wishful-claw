// T-312 第二刀 — 历史脏数据的渲染兜底契约。
//
// **为什么要有这一层**：worker 侧已经能拦住新数据（剥标签 + 救回真调用），但
// 已经落库的消息改不回来。这些消息的正文里原样存着
// `<invoke name="Terminal"><parameter name="action">read</parameter></invoke>`。
//
// 摊在正文里不只是难看：markdown 会把尖括号当 HTML，吞掉一部分、留下碎片，
// 看上去像软件渲染坏了。而这轮的真相是「工具调用被模型写成文本、根本没执行」。
//
// 判据（2026-11-13 修订）：不崩、不乱布局、**正文与提示里都不出现协议标签**，
// 且**不再把原始 XML 折叠进代码块** —— 上一版留档的结果是气泡里框着一大坨
// XML，比脏数据本身还丑，而且那些调用没执行，参数值没有查的价值。

import assert from 'node:assert/strict'
import { softenProtocolLeak } from '../../src/renderer/src/components/chat/AssistantMessage/protocol-leak-render'

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

/** 泄漏处理后的文本里，这几样一个都不许有。 */
function assertNoTags(text: string, where: string): void {
  check(!text.includes('<invoke'), `${where}：不许出现 invoke 标签`)
  check(!text.includes('<parameter'), `${where}：不许出现 parameter 标签`)
  check(!text.includes('<行动名称'), `${where}：不许出现中文前缀`)
  check(!text.includes('DSML'), `${where}：不许出现 DSML 分隔符`)
  check(!text.includes('```'), `${where}：不许再框代码块留档原文`)
}

// ── 普通正文：一个字都不许动 ────────────────────────────────────────────────

{
  const plain = '普通回复，没有任何标签。\n\n第二段。'
  const result = softenProtocolLeak(plain)
  eq(result.text, plain, '普通正文原样返回')
  eq(result.leaked, false, '普通正文不算泄漏')
}

{
  eq(softenProtocolLeak('').text, '', '空串安全')
  eq(softenProtocolLeak('').leaked, false, '空串不算泄漏')
}

{
  // 含尖括号但语义是数学比较：不许动。这条最容易误伤。
  const math = '当 n < 10 且 m > 3 时成立。'
  const result = softenProtocolLeak(math)
  eq(result.text, math, '数学比较原样保留')
  eq(result.leaked, false, '数学比较不算泄漏')
}

// ── 完整调用块：摘干净 + 一句说明，不留原文 ────────────────────────────────

{
  const live = [
    '我继续等打包结果。',
    '<行动名称=read_terminal>',
    '<invoke name="Terminal">',
    '<parameter name="action">read</parameter>',
    '<parameter name="terminalId">term-7f9b8883-2c34-4d3a-9846-41cc445313c0</parameter>',
    '</invoke>'
  ].join('\n')

  const result = softenProtocolLeak(live)

  eq(result.leaked, true, '现场原文算泄漏')
  assertNoTags(result.text, '完整调用块')
  check(result.text.includes('我继续等打包结果。'), '调用块前面的正文必须保留')
  check(result.text.includes('1 处工具调用未执行'), '必须告知这一轮工具没执行，并报出块数')
  check(!result.text.includes('term-7f9b8883'), '原始参数值不再留档（那些调用本来就没执行）')
}

{
  // DSML 全角分隔符包住每个标签的形态（DeepSeek 原生协议没剥干净）：
  // `<` 后面不是 `invoke` 而是分隔符，按 `<invoke` 写的正则一个都匹配不到。
  const dsml = [
    '我先跑一条命令。',
    '<｜｜DSML｜｜ calls>',
    '<｜｜DSML｜｜ invoke name="Bash">',
    '<｜｜DSML｜｜ parameter name="command">ls -la</｜｜DSML｜｜ parameter>',
    '</｜｜DSML｜｜ invoke>',
    '</｜｜DSML｜｜ calls>'
  ].join('\n')

  const result = softenProtocolLeak(dsml)

  eq(result.leaked, true, 'DSML 形态算泄漏')
  assertNoTags(result.text, 'DSML 形态')
  check(result.text.includes('我先跑一条命令。'), 'DSML 形态下的正文保留')
  check(result.text.includes('1 处工具调用未执行'), 'DSML 形态同样报块数')
  check(!result.text.includes('ls -la'), 'DSML 形态下的参数值也不留档')
}

{
  // 多个调用块：各自摘掉，块数准确，不许互相吞并。
  const two = [
    '<invoke name="Read"><parameter name="file_path">a.cs</parameter></invoke>',
    '<invoke name="Bash"><parameter name="command">ls</parameter></invoke>'
  ].join('\n\n')

  const result = softenProtocolLeak(two)

  eq(result.leaked, true, '两个块算泄漏')
  assertNoTags(result.text, '两个块')
  check(result.text.includes('2 处工具调用未执行'), '两个块要报 2')
}

{
  // 整条消息就是调用块、没有正文：不能渲染出一个空气泡。
  const onlyBlock = '<invoke name="Read"><parameter name="file_path">x</parameter></invoke>'
  const result = softenProtocolLeak(onlyBlock)
  check(result.text.trim().length > 0, '整条都是调用块时仍有可见提示')
  check(!result.text.startsWith('```'), '不许一上来就是代码块')
  assertNoTags(result.text, '纯调用块')
}

// ── 残缺标记：删壳，同样不留档 ─────────────────────────────────────────────

{
  // 模型写到一半断了：只有前缀和孤立闭标签，没有可折叠的完整块。
  const stray = '我先看看。\n<行动名称=read_terminal>\n</invoke>'
  const result = softenProtocolLeak(stray)

  eq(result.leaked, true, '残缺标记算泄漏')
  assertNoTags(result.text, '残缺标记')
  check(result.text.includes('我先看看。'), '前缀正文保留')
  check(result.text.includes('残缺'), '明确说明这是残缺标记')
}

{
  // 只有孤立闭标签、且没有任何正文：不能返回空串（空气泡）。
  const result = softenProtocolLeak('</parameter>')
  check(result.text.trim().length > 0, '只剩孤立标记时仍有可见提示')
}

// ── 病态数据：只报数，不逐条展开，气泡不许被撑爆 ───────────────────────────

{
  // 模型抽风连吐 10 个调用块：一句「10 处」带过，长度必须远小于原文。
  const many = Array.from(
    { length: 10 },
    (_, i) => `<invoke name="Read"><parameter name="file_path">f${i}</parameter></invoke>`
  ).join('\n')

  const result = softenProtocolLeak(many)

  eq(result.leaked, true, '十个块算泄漏')
  assertNoTags(result.text, '十个块')
  check(result.text.includes('10 处工具调用未执行'), '超出的块只报数，不逐条展开')
  check(result.text.length < many.length / 2, '渲染长度必须远小于原文，否则等于没收拾')
}

console.log(`protocol-leak-render checks passed: ${checks}`)
