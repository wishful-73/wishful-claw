/*
 * T-574 回归：同一会话里标题撞名，后来的加 ` (2)`、` (3)`（老大 2026-12-04 定的方案）。
 *
 * 病根不是「两个 tab」——并发开两个 tab 是功能（T-572 已撤销）——而是 dock 只显示标题，
 * 两个 tab 同名之后用户和模型都只能靠 `terminalId` 区分，而 dock 不显示 id。
 *
 * 钉四件事：
 *   ① 不撞名时标题原样不动（不能给第一个 tab 平白加个 (2)）；
 *   ② 撞名时从 2 开始往上取**最小的空闲序号**（不是「个数 +1」，关掉中间那个不许把号跳大）；
 *   ③ 空标题不造名字（回落成 shell 文件名是调用方的事，这里不掺和）；
 *   ④ 大小写 / 前后空格不折叠 —— `Build` 与 `build` 在 dock 上肉眼可分，替用户认它们是猜。
 */

import assert from 'node:assert/strict'

import { resolveUniqueTerminalTitle } from '../../src/host/terminal/terminal-title'

let checks = 0

function eq(actual: unknown, expected: unknown, description: string): void {
  checks += 1
  assert.strictEqual(actual, expected, description)
}

// ── ① 不撞名：不动 ────────────────────────────────────────────────────────────

eq(resolveUniqueTerminalTitle('Agent: npm run dev', []), 'Agent: npm run dev', '没人和它撞就不改名')
eq(
  resolveUniqueTerminalTitle('Agent: npm run dev', ['Agent: npm run build']),
  'Agent: npm run dev',
  '别人标题不同就不动'
)

// ── ② 撞名：最小空闲序号 ──────────────────────────────────────────────────────

eq(resolveUniqueTerminalTitle('build', ['build']), 'build (2)', '第二次同名从 2 起')
eq(resolveUniqueTerminalTitle('build', ['build', 'build (2)']), 'build (3)', '第三次同名接 3')
eq(
  resolveUniqueTerminalTitle('build', ['build', 'build (2)', 'build (3)']),
  'build (4)',
  '第四次同名接 4'
)
eq(
  resolveUniqueTerminalTitle('build', ['build', 'build (3)']),
  'build (2)',
  '中间号空着就填 2，不许跳到 4（关掉中间那个 tab 后序号才会跳大）'
)
eq(
  resolveUniqueTerminalTitle('build', ['build (2)', 'build']),
  'build (3)',
  '取号与账本顺序无关'
)
eq(resolveUniqueTerminalTitle('   build   ', ['build']), 'build (2)', '前后空格先削掉再比')

// ── ③ 空标题：不造名字 ────────────────────────────────────────────────────────

eq(resolveUniqueTerminalTitle('', ['build']), '', '空标题原样返回，不变成 " (2)"')
eq(resolveUniqueTerminalTitle('   ', []), '', '纯空格等同空标题')

// ── ④ 大小写 / 空格不折叠 ────────────────────────────────────────────────────

eq(resolveUniqueTerminalTitle('Build', ['build']), 'Build', '大小写不同就是不同标题，不加号')
eq(resolveUniqueTerminalTitle('build', ['build ']), 'build', '账本里的尾巴空格不算同一个（标题建时已 trim）')

// 标题里本来就带括号时也照常工作 —— 不解析形态，只在末尾接号。
eq(
  resolveUniqueTerminalTitle('Agent: foo (1)', ['Agent: foo (1)']),
  'Agent: foo (1) (2)',
  '名字里已有括号也不猜它的含义，照样接号'
)

console.log(`terminal-title: ${checks} 项断言通过`)
