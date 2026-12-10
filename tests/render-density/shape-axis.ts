/*
 * S-248 形态轴（card / line）—— 从 `program.ts` 拆出来的那一半。
 *
 * 拆分理由见 `program.ts` 里那段注释：判据表加到 500 行以上，门禁开始喊停；
 * 这里只碰 `deriveProcessRenderForm` / `shouldRenderToolAsLine` 两个函数，
 * 与「开合 / 限高」那几组没有共享状态，是最干净的一刀。
 *
 * `test` 由入口传进来（而不是各文件各自攒一个数组）：判据总数只能是**一个**数，
 * 分开数会在「一半失败但另一半还打印通过」时骗人。
 */

import assert from 'node:assert/strict'
import {
  deriveProcessRenderForm,
  shouldRenderToolAsLine
} from '../../src/renderer/src/components/chat/render-density'

/** 入口的 `test(name, run)`：登记一条判据。 */
type Register = (name: string, run: () => void) => void

export function registerShapeAxisTests(test: Register): void {
  test('只有 text 档换形态，compact / detail 一个像素不动', () => {
    assert.equal(deriveProcessRenderForm('text'), 'line')
    assert.equal(deriveProcessRenderForm('compact'), 'card')
    assert.equal(deriveProcessRenderForm('detail'), 'card')
  })

  test('text 档：普通工具降级成行', () => {
    for (const name of ['Read', 'Edit', 'Write', 'Bash', 'PowerShell', 'Grep', 'Glob', 'mcp__x__y']) {
      assert.equal(
        shouldRenderToolAsLine({
          density: 'text',
          toolName: name,
          status: 'completed',
          requiresApproval: false,
          hasVisualResult: false,
          keepAsCardToolNames: new Set<string>()
        }),
        true,
        name
      )
    }
  })

  test('compact / detail 档一律不降级', () => {
    for (const density of ['compact', 'detail'] as const) {
      assert.equal(
        shouldRenderToolAsLine({
          density,
          toolName: 'Read',
          status: 'completed',
          requiresApproval: false,
          hasVisualResult: false,
          keepAsCardToolNames: new Set<string>()
        }),
        false,
        density
      )
    }
  })

  test('text 档也不降级：交互类 / 输出即结果 / 待审批', () => {
    const keep = new Set(['AskUserQuestion', 'SubmitPlanReview', 'create_goal'])
    // 交互类 —— 一行字点不了
    for (const name of keep) {
      assert.equal(
        shouldRenderToolAsLine({
          density: 'text',
          toolName: name,
          status: 'completed',
          requiresApproval: false,
          hasVisualResult: false,
          keepAsCardToolNames: keep
        }),
        false,
        name
      )
    }
    // 输出即结果 —— 藏起来等于没做
    assert.equal(
      shouldRenderToolAsLine({
        density: 'text',
        toolName: 'Read',
        status: 'completed',
        requiresApproval: false,
        hasVisualResult: true,
        keepAsCardToolNames: keep
      }),
      false
    )
    // 待审批 —— 安全底线，不能只剩一行字
    assert.equal(
      shouldRenderToolAsLine({
        density: 'text',
        toolName: 'Bash',
        status: 'pending_approval',
        requiresApproval: true,
        hasVisualResult: false,
        keepAsCardToolNames: keep
      }),
      false
    )
    assert.equal(
      shouldRenderToolAsLine({
        density: 'text',
        toolName: 'Bash',
        status: 'running',
        requiresApproval: true,
        hasVisualResult: false,
        keepAsCardToolNames: keep
      }),
      false
    )
  })

  test('text 档错误照样降级（错误靠红字表达，不靠浮出卡片）', () => {
    assert.equal(
      shouldRenderToolAsLine({
        density: 'text',
        toolName: 'Edit',
        status: 'error',
        requiresApproval: false,
        hasVisualResult: false,
        keepAsCardToolNames: new Set<string>()
      }),
      true
    )
  })
}
