// T-612 — 右侧悬浮条（回合导航）的顺序契约。
//
// 老大原话（2026-12-08 15:22）：
//   「聊天窗本身是按照时间加载历史消息的 在右侧有个悬浮条里面有用户发送的消息定位，
//     刚刚才发现右侧悬浮条顺序是乱的，没有根据时间来」
//
// 15:25 又追问：「sortOrder 从来就没什么用，理论上都是根据时间来的……
//    sortOrder 好像更偏向于是类型之类的东西吧，要不要去掉这个……」
//
// ── 定性（为什么不是「去掉」而是「降级」）──────────────────────
//
// `messages.sort_order` 是**渲染层数组下标快照**（`session.messages.indexOf`）：
// 数组一变就重排，压缩插 boundary+summary 时会整体错位，部分路径还写死 0。
// 它不是类型字段（类型在 `role` / `meta` 里），也不能当时间用。
// 但**不能删**：同一毫秒内的多条消息（压缩工件对就共用 createdAt）要靠它做稳定 tie-break，
// 删了排序就不稳定。所以口径是「时间第一，sortOrder 只当同毫秒兜底」。
//
// 本套件钉六件事（对应单据 §五）：
//   1. 乱序输入 → 输出时间单调；
//   2. sortOrder = 0 的行不许越位（这正是线上那个 bug）；
//   3. 同毫秒仍按 sortOrder 排（tie-break 没被删）；
//   4. position 也单调（estimatedTop 累加没被乱序污染）；
//   5. 比较器本身：时间优先、sortOrder 兜底；
//   6. 幂等：已有序输入结果不变。

import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { MessageLocatorSource } from '../../src/renderer/src/components/chat/MessageList/utils'

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

/** 一条能出 rail 标记的普通用户消息（markerKind = 'user'）。 */
function userSource(id: string, createdAt: number, sortOrder: number): MessageLocatorSource {
  return {
    id,
    role: 'user',
    content: `消息 ${id}`,
    meta: undefined,
    createdAt,
    sortOrder
  }
}

async function main(): Promise<void> {
  // `locator-utils` 静态依赖链会经 context-compression 拉进 Electron IPC client，
  // node 下没有 window。照 tests/background-wake-message 的做法垫一个空壳，
  // 只为让模块图能加载 —— 本套件一行 IPC 都不调。
  ;(globalThis as unknown as { window: unknown }).window = {
    electron: {
      ipcRenderer: {
        invoke: async () => undefined,
        send: () => undefined,
        on: () => undefined,
        removeListener: () => undefined
      }
    }
  }

  const { buildAssistantRailLayout, compareLocatorChronology, shouldShowAssistantRailMarker } = await import(
    '../../src/renderer/src/components/chat/MessageList/locator-utils'
  )

  /** 造 layout 输入的最小外壳 —— 不测文案，所以 t 只返回 key。 */
  function layoutOf(sources: MessageLocatorSource[]) {
    return buildAssistantRailLayout({
      sources,
      streamingMessageId: null,
      measuredHeights: new Map(),
      hiddenCompactSummaryIds: new Set(),
      t: ((key: string) => key) as never
    })
  }

  // ── 1. 乱序输入 → 输出时间单调 ───────────────────────────────
  {
    const shuffled = [
      userSource('c', 1_700, 2),
      userSource('a', 1_000, 0),
      userSource('d', 2_000, 1),
      userSource('b', 1_500, 9)
    ]
    const { items } = layoutOf(shuffled)

    check(items.length === 4, `四条用户消息都应出标记，实际 ${items.length}`)
    for (let i = 1; i < items.length; i++) {
      check(
        items[i - 1].createdAt <= items[i].createdAt,
        `rail 顺序必须按时间单调：第 ${i - 1} 条 ${items[i - 1].createdAt} > 第 ${i} 条 ${items[i].createdAt}`
      )
    }
    check(
      items.map((item) => item.id).join(',') === 'a,b,c,d',
      `期望 a,b,c,d，实际 ${items.map((item) => item.id).join(',')}`
    )
  }

  // ── 2. sortOrder = 0 的行不许越位（线上 bug 的锚点）─────────
  //
  // 改前：比较器 sortOrder 优先 ⇒ 这条 0 号（时间在中间）会排到最顶上，
  // 因为 fallback 那批是「时间戳 + 下标」（1.7e12 量级）。
  // 改后：时间说了算，它就该待在中间。
  {
    const { items } = layoutOf([
      userSource('early', 1_000, 5),
      userSource('zero', 1_500, 0),
      userSource('late', 2_000, 7)
    ])

    check(
      items.map((item) => item.id).join(',') === 'early,zero,late',
      `sortOrder=0 的行必须留在它自己的时间位置，实际 ${items.map((item) => item.id).join(',')}`
    )
  }

  // ── 3. 同毫秒仍按 sortOrder 排（tie-break 不许丢）─────────────
  //
  // 压缩工件对（boundary + summary）在毫秒不够时共用同一个 createdAt，
  // 先后全靠 sortOrder。删掉 tie-break 就会被引擎任意重排。
  {
    const same = 1_700
    const { items } = layoutOf([
      userSource('second', same, 2),
      userSource('first', same, 1)
    ])

    check(
      items.map((item) => item.id).join(',') === 'first,second',
      `同毫秒必须按 sortOrder 排，实际 ${items.map((item) => item.id).join(',')}`
    )
  }

  // ── 4. position 单调（estimatedTop 没被乱序污染）───────────────
  {
    const { items, totalEstimatedHeight } = layoutOf([
      userSource('c', 3_000, 0),
      userSource('a', 1_000, 0),
      userSource('b', 2_000, 0)
    ])

    check(totalEstimatedHeight > 0, `totalEstimatedHeight 必须为正，实际 ${totalEstimatedHeight}`)
    for (let i = 1; i < items.length; i++) {
      check(
        items[i - 1].position <= items[i].position,
        `position 必须单调不减：第 ${i - 1} 条 ${items[i - 1].position} > 第 ${i} 条 ${items[i].position}`
      )
    }
    check(
      items.every((item, index) => item.index === index + 1),
      'item.index 应当是从 1 开始的连续序号'
    )
  }

  // ── 5. 比较器本身：时间优先、sortOrder 兜底 ─────────────────────
  {
    const early = userSource('x', 1_000, 99)
    const late = userSource('y', 2_000, 0)
    check(compareLocatorChronology(early, late) < 0, '时间早的必须排前面，哪怕 sortOrder 更大')
    check(compareLocatorChronology(late, early) > 0, '反向比较必须为正')

    const sameA = userSource('a', 5_000, 1)
    const sameB = userSource('b', 5_000, 2)
    check(compareLocatorChronology(sameA, sameB) < 0, '同毫秒时 sortOrder 小的排前面')
    check(compareLocatorChronology(sameA, { ...sameA }) === 0, '两个键都一样时必须返回 0')
  }

  // ── 6. 调用方传进来已经有序时结果不变（幂等）──────────────────
  {
    const ordered = [userSource('a', 1_000, 0), userSource('b', 2_000, 1)]
    const once = layoutOf(ordered).items.map((item) => item.id).join(',')
    const twice = layoutOf(ordered).items.map((item) => item.id).join(',')
    check(once === twice, '同一输入两次布局结果必须一致')
    check(once === 'a,b', `已有序输入不应被改动，实际 ${once}`)
  }

  // ── 7. T-660：后台子 agent 回执不进用户消息导航条 ──────────────
  {
    const wake: MessageLocatorSource = {
      id: 'wake',
      role: 'user',
      content: '[Background sub-agent research]:\n报告正文',
      meta: undefined,
      createdAt: 1_500,
      sortOrder: 1
    }
    const normal = userSource('normal', 1_000, 0)
    check(
      shouldShowAssistantRailMarker(wake, new Set()) === false,
      '后台子 agent 唤醒消息不应出 rail 标记'
    )
    check(
      shouldShowAssistantRailMarker(normal, new Set()) === true,
      '普通用户消息仍应出 rail 标记'
    )

    const { items } = layoutOf([normal, wake, userSource('after', 2_000, 2)])
    check(
      items.map((item) => item.id).join(',') === 'normal,after',
      `唤醒消息不应出现在 rail 中，实际 ${items.map((item) => item.id).join(',')}`
    )

    // T-685：三条旁路（<system 前缀 / compressionStatus / 大写完成回执）也不出 rail 标记
    const sysPrefix: MessageLocatorSource = {
      id: 'sys-prefix',
      role: 'user',
      content: '<system-reminder>ignore me</system-reminder>',
      meta: undefined,
      createdAt: 1_600,
      sortOrder: 2
    }
    const compStatus: MessageLocatorSource = {
      id: 'comp-status',
      role: 'user',
      content: '',
      meta: { compressionStatus: {} } as unknown as MessageLocatorSource['meta'],
      createdAt: 1_700,
      sortOrder: 3
    }
    const completedUpper: MessageLocatorSource = {
      id: 'completed-upper',
      role: 'user',
      content: '[Background Sub-Agent Completed]\n  ID: wc_1',
      meta: undefined,
      createdAt: 1_800,
      sortOrder: 4
    }
    check(shouldShowAssistantRailMarker(sysPrefix, new Set()) === false, '<system 前缀不算 rail 标记')
    check(shouldShowAssistantRailMarker(compStatus, new Set()) === false, 'compressionStatus 不算 rail 标记')
    check(shouldShowAssistantRailMarker(completedUpper, new Set()) === false, '大写后台完成回执不算 rail 标记')
    check(
      layoutOf([normal, sysPrefix, compStatus, completedUpper]).items.map((item) => item.id).join(',') === 'normal',
      '三条旁路都应被 rail layout 过滤掉'
    )
  }

  // ── 8. T-685：单条用户消息也要出导航条，不能被 items.length < 2 吞掉 ──
  {
    const solo = layoutOf([userSource('solo', 1_000, 0)]).items
    check(solo.length === 1, `单条用户消息应产出一个 rail 项，实际 ${solo.length}`)
    const { AssistantReplyRail } = await import(
      '../../src/renderer/src/components/chat/MessageList/AssistantReplyRail'
    )
    const markup = renderToStaticMarkup(
      createElement(AssistantReplyRail, {
        items: solo,
        activeMessageIds: new Set<string>(),
        onJump: () => undefined
      })
    )
    check(markup.length > 0, 'T-685：只有 1 个 rail 项时导航条也必须渲染，不能直接返回 null')
  }

  console.log(`T-612 rail-order: ${checks} 条断言全绿`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
