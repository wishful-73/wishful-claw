// T-611 — 盒内贴底判据。
//
// 老大原话（2026-12-08 15:20）：
//   「极简模式 我们过程不是在 折叠区域的内容盒里面滚动么，贴底效果不佳，
//     跑着跑着就没有贴底了」
//
// 本套件钉的是**判据**，不是观感：
//   1. 内容长高、scrollTop 不动 → 判为仍在跟随（这就是「跑着跑着就掉」的根因，旧判据在这里为假）；
//   2. scrollHeight 不变、距离变大 → 判为用户上滚（让位）；
//   3. 内容长高后目标 = 物理底（scrollHeight - clientHeight，无提前量）；
//   4. 用户滚回底部 → 重新跟随；
//   5. 已在让位状态、且没回到底部 → 继续让位（不抢视线）；
//   6. 幂等：同一几何反复求值结果恒定。

import assert from 'node:assert/strict'
import {
  decideStickAfterScroll,
  distanceFromBottom,
  resolveStickTarget,
  type StickGeometry
} from '../../src/renderer/src/components/chat/AssistantMessage/stick-to-bottom-decision'
import { BOTTOM_PIN_THRESHOLD } from '../../src/renderer/src/components/chat/MessageList/scroll-follow'

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

function geo(scrollTop: number, scrollHeight: number, clientHeight = 600): StickGeometry {
  return { scrollTop, scrollHeight, clientHeight }
}

// ── 1. 钉住本单的根因：内容长高不等于用户上滚 ──────────────────────
{
  // 上一帧：内容 1200，视口 600，贴底在 600。
  const previous = geo(600, 1200)
  // 内容长到 1600，scrollTop 被浏览器/上一帧留在 600 —— 距离从 0 变成 400。
  const current = geo(600, 1600)
  eq(distanceFromBottom(previous), 0, '前情：上一帧是贴底的')
  eq(distanceFromBottom(current), 400, '长高后距离变成 400（远超 24 阈值，旧判据在这里必假）')
  check(
    decideStickAfterScroll({ sticking: true, previous, current }),
    '内容长高 400px 不是用户上滚 —— 必须继续跟随（旧判据「距离 < 24」在这里判掉跟随，就是本单）'
  )
}

// ── 2. 内容没长高，用户往上滚了 → 让位 ──────────────────────────────
{
  const previous = geo(600, 1200)
  const current = geo(300, 1200) // 往上滚 300
  check(
    !decideStickAfterScroll({ sticking: true, previous, current }),
    'scrollHeight 未变而 scrollTop 退了 300 —— 这是用户上滚，必须让位'
  )
}

// ── 3. 跟随目标 = 物理底，无提前量 ──────────────────────────────────
{
  eq(resolveStickTarget(geo(0, 1600)), 1000, '目标是 scrollHeight - clientHeight')
  eq(resolveStickTarget(geo(0, 400)), 0, '内容不足一屏时目标为 0')
  eq(resolveStickTarget(geo(0, 600)), 0, '内容正好一屏时目标为 0')
  // 反证：目标里不许出现「留白 / 提前量」那种偏移
  const target = resolveStickTarget(geo(0, 1600))
  eq(target + 600, 1600, '写入目标后视口底边正好压在内容底上')
}

// ── 4. 用户滚回底部 → 重新跟随 ──────────────────────────────────────
{
  const previous = geo(200, 1200) // 让位中
  const current = geo(600, 1200) // 滚到底
  check(
    decideStickAfterScroll({ sticking: false, previous, current }),
    '用户手动滚回底部，必须重新跟随'
  )
  // 即便几何没变（没有任何变化），只要贴底就还是跟
  check(
    decideStickAfterScroll({ sticking: false, previous: current, current }),
    '已经贴底的状态下，stick 标志必须能自愈回 true'
  )
}

// ── 5. 让位中且没回到底部 → 继续让位 ────────────────────────────────
{
  const previous = geo(200, 1200)
  const current = geo(180, 1200) // 又往上滚了一点
  check(
    !decideStickAfterScroll({ sticking: false, previous, current }),
    '已经在让位、用户还在往上看 —— 不许抢回视线'
  )
  // 长高也不能把让位状态抢回来（用户正在读上面的内容）
  const grew = geo(180, 1500)
  check(
    !decideStickAfterScroll({ sticking: false, previous, current: grew }),
    '让位期间内容长高也不能抢回跟随 —— 那是「1 秒几十次跳动」的来源'
  )
}

// ── 6. 幂等：同一几何反复求值结果恒定 ───────────────────────────────
{
  const previous = geo(600, 1200)
  const current = geo(600, 1400)
  const first = decideStickAfterScroll({ sticking: true, previous, current })
  const second = decideStickAfterScroll({ sticking: true, previous, current })
  const third = decideStickAfterScroll({ sticking: true, previous, current })
  eq(first, second, '同一几何第一次与第二次结果必须一致')
  eq(second, third, '同一几何第三次结果必须一致（纯函数不可能自激）')
}

// ── 7. 首帧（没有 previous）────────────────────────────────────────
{
  check(
    decideStickAfterScroll({ sticking: true, previous: null, current: geo(0, 1600) }),
    '首帧没得比，但盒子刚挂载就该贴底 —— 判为跟随'
  )
  check(
    !decideStickAfterScroll({ sticking: false, previous: null, current: geo(0, 1600) }),
    '首帧且已让位 —— 不动'
  )
}

// ── 8. 阈值边界 ────────────────────────────────────────────────────
{
  const at = geo(0, 600 + BOTTOM_PIN_THRESHOLD)
  eq(distanceFromBottom(at), BOTTOM_PIN_THRESHOLD, `距离正好 ${BOTTOM_PIN_THRESHOLD}px`)
  check(
    decideStickAfterScroll({ sticking: false, previous: null, current: at }),
    '距离等于阈值仍算贴着底（闭区间，避免边界抖动）'
  )
  const past = geo(0, 600 + BOTTOM_PIN_THRESHOLD + 1)
  check(
    !decideStickAfterScroll({ sticking: false, previous: null, current: past }),
    '超过阈值 1px 就不算贴底（让位状态下不抢回来）'
  )
}

// ── 9. 夹取后的几何不许产生负距离 ──────────────────────────────────
{
  eq(distanceFromBottom(geo(9999, 1200)), 0, 'scrollTop 超过可滚范围时距离按 0 算，不出负数')
}

console.log(`T-611 stick-to-bottom: ${checks} 条断言全绿`)
