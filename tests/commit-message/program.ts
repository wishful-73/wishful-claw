/*
 * T-146 回归：AI 生成提交信息的规范化闸门。
 *
 * 病根：`generate-commit-message.ts` 两个函数曾无条件 `return ''`，UI 按钮
 * 真实可点，点下去必然落到「生成失败」。现在拆成「没有可提交内容」/
 * 「模型调用失败」/「模型返回空」三种可区分结果，并且模型吐回来的东西
 * 必须能过 git 的格式要求。
 *
 * 这里只钉 `normalizeCommitMessage` 这个纯函数 —— 它把「模型返回的任意文本」
 * 收敛成「git 能用的一行 subject + 可选 body」。模型会给代码围栏、会加引号、
 * 会写 "Commit message:" 前缀、会把 subject 写成一段，这些都得在这里拦住。
 *
 * 网络/worker 那条路径不在这里测（需要真实 provider），由人工验证覆盖。
 */

import assert from 'node:assert/strict'

import { normalizeCommitMessage } from '../../src/renderer/src/lib/git/generate-commit-message'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const MAX_SUBJECT = 72

// ── 正向：正常输入原样通过 ───────────────────────────────────────────────────

test('普通一行提交信息原样保留', () => {
  assert.equal(
    normalizeCommitMessage('fix: stop session cache from growing forever'),
    'fix: stop session cache from growing forever'
  )
})

test('subject + body 的消息保结构', () => {
  const input = 'feat: add idle eviction\n\nEvict sessions that have been idle for two hours.\nCaps the resident set at eight entries.'
  const out = normalizeCommitMessage(input)
  assert.equal(out.split('\n')[0], 'feat: add idle eviction')
  assert.ok(out.includes('\n\n'), 'subject 与 body 之间必须有空行')
  assert.ok(out.includes('Evict sessions'), 'body 内容不该丢')
})

// ── 反向：模型常见的包装要剥掉 ───────────────────────────────────────────────

test('```fence 围栏被剥掉', () => {
  const out = normalizeCommitMessage('```\nchore: bump deps\n```')
  assert.equal(out, 'chore: bump deps')
})

test('```text 带语言标识的围栏也剥掉', () => {
  const out = normalizeCommitMessage('```text\ndocs: clarify setup steps\n```')
  assert.equal(out, 'docs: clarify setup steps')
})

test('整体包裹的引号被剥掉', () => {
  assert.equal(normalizeCommitMessage('"fix: null guard"'), 'fix: null guard')
  assert.equal(normalizeCommitMessage("'fix: null guard'"), 'fix: null guard')
})

test('"Commit message:" 前缀被剥掉', () => {
  assert.equal(normalizeCommitMessage('Commit message: feat: add X'), 'feat: add X')
  assert.equal(normalizeCommitMessage('提交说明：修复空指针'), '修复空指针')
})

test('text 类型的 envelope 围栏（```text 不带换行闭合）不吞正文', () => {
  const out = normalizeCommitMessage('```\nrefactor: split the handler\n\nNo behaviour change.\n```\n')
  assert.equal(out.split('\n')[0], 'refactor: split the handler')
  assert.ok(out.includes('No behaviour change.'))
})

// ── 边界：长度与空行 ────────────────────────────────────────────────────────

test('subject 超过 72 字符被硬截断', () => {
  const long = 'a'.repeat(120)
  const out = normalizeCommitMessage(long)
  assert.equal(out.length, MAX_SUBJECT, `截断后应为 ${MAX_SUBJECT} 字符，实际 ${out.length}`)
})

test('正好 72 字符的 subject 不被截断', () => {
  const exact = 'b'.repeat(MAX_SUBJECT)
  assert.equal(normalizeCommitMessage(exact).length, MAX_SUBJECT)
})

test('subject 结尾的句号被去掉', () => {
  assert.equal(normalizeCommitMessage('fix: guard the null case.'), 'fix: guard the null case')
})

test('连续多个空行被压成一个空行', () => {
  const out = normalizeCommitMessage('feat: x\n\n\n\n\nbody line')
  assert.ok(!out.includes('\n\n\n'), '不该出现连续两个以上的换行')
  assert.equal(out, 'feat: x\n\nbody line')
})

test('行尾空白被清掉', () => {
  const out = normalizeCommitMessage('feat: x   \n\nbody   ')
  assert.equal(out, 'feat: x\n\nbody')
})

// ── 极端：空 / 仅空白 / 仅围栏 ──────────────────────────────────────────────

test('空串返回空串（由调用方判定为 empty 失败）', () => {
  assert.equal(normalizeCommitMessage(''), '')
})

test('只有空白的输入返回空串', () => {
  assert.equal(normalizeCommitMessage('   \n\n  \t '), '')
})

test('只有一对围栏、没有内容，返回空串', () => {
  assert.equal(normalizeCommitMessage('```\n```'), '')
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

console.log(`\ncommit-message: ${passed}/${tests.length} 通过`)
if (failures.length > 0) {
  console.error(`失败：${failures.join('、')}`)
  process.exit(1)
}
