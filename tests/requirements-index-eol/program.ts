/*
 * T-589 回归：`docs:index:check` 不许被行尾差异判成「总览过期」。
 *
 * 现场（2026-12-04 21:3x t3-iter-16 收尾推 main 时）：`core.autocrlf=true` 的干净检出上，
 * **不跑** `docs:index` 直接 `docs:index:check` 必红，而内容一个字都没变 ——
 * `git hash-object` 与索引 blob 同 SHA、同字节数（10035），`git status` 仍报 `M`。
 * 后果不是多跑一条命令，是 push 被 pre-push 拦下，而提示写着「确需绕过：--no-verify」——
 * 一个「重跑一次就好」的假红，最容易把人训练成习惯性绕过门禁。
 *
 * 钉三件事：
 *   1. `normalizeEol` 把 CRLF 压成 LF，LF 原样返回；
 *   2. 同内容、不同行尾 ⇒ 判为**一致**（这就是线上那个假红）；
 *   3. 内容真的不同 ⇒ 仍然判为**不一致**（证明修的是行尾，不是把校验关掉）。
 *
 * 跑法沿用 T-582 那套 CJS bundle：`scripts/requirements-index.mjs` 的生成入口守在
 * `if (import.meta.main)` 后面，CJS 下为空，import 纯函数不会去重写 `docs/REQUIREMENTS.md`。
 */
import assert from 'node:assert/strict'

import { normalizeEol } from '../../scripts/requirements-index.mjs'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

test('CRLF 压成 LF，LF 原样', () => {
  assert.equal(normalizeEol('a\r\nb\r\n'), 'a\nb\n')
  assert.equal(normalizeEol('a\nb\n'), 'a\nb\n')
  assert.equal(normalizeEol(''), '')
})

test('同内容不同行尾 ⇒ 一致（线上那个假红）', () => {
  const rendered = '# 需求总览\n\n| x | y |\n'
  const checkedOutAsCrlf = rendered.replace(/\n/g, '\r\n')
  assert.equal(normalizeEol(checkedOutAsCrlf), normalizeEol(rendered))
})

test('内容真的不同 ⇒ 仍然不一致（不是把校验关掉）', () => {
  const rendered = '# 需求总览\n\n| x | y |\n'
  const stale = '# 需求总览\n\n| x | z |\n'
  assert.notEqual(normalizeEol(stale), normalizeEol(rendered))
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`ok - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok - ${name}\n${error instanceof Error ? error.stack : error}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed} 组断言失败`)
  process.exit(1)
}
console.log(`requirements-index eol checks passed (${tests.length} assertions).`)
