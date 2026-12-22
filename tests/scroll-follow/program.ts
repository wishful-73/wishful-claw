// T-566 — 贴底跟随契约（替代已删除的 scroll-watermark / scroll-collapse-gate 套件）。
//
// 老大的判据（2026-12-03 10:45）：
//
//   「不能接受的是一秒内几十次的跳动。我们一直纠结的抖动不是回收问题，
//     而是 1 秒内疯狂无效回收。」
//
// 所以本套件钉的不是「回收多少」，而是**跟随系统里还剩几个能写 scrollTop 的入口**：
// 只有一个。下面每条断言都在证明「判据是纯几何、无状态、不会自激」。
//
// 四组：
// 1. 跟随目标 = 物理底，没有提前量、没有留白目标（旧版 realBottom + gapTarget 留下的 240px
//    就是老大看到的留白，也是「补 → 涨 → 收」振荡的振幅）。
// 2. 布局 clamp 识别 —— 内容变矮导致的 scrollTop 回退不能被当成「用户往上滚」，
//    这是「一折叠就永久失去跟随」的唯一防线。
// 3. 夹取（2026-10-29 崩溃修复的回归项，不可丢）。
// 4. 幂等：同一个几何反复求值结果恒定 —— 纯函数不可能自激。

import assert from 'node:assert/strict'
import {
  BOTTOM_PIN_THRESHOLD,
  BOTTOM_RESERVE_DEFAULT_PX,
  LAYOUT_CLAMP_EPSILON,
  clampScrollTop,
  isLayoutClamp,
  resolveFollowTarget,
  shouldStayPinned
} from '../../src/renderer/src/components/chat/MessageList/scroll-follow'
import {
  AUTO_COLLAPSE_SETTLE_MS,
  notifyAutoCollapse,
  resetAutoCollapseListeners,
  subscribeAutoCollapse
} from '../../src/renderer/src/components/chat/MessageList/auto-collapse-signal'

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

// ── 1. 跟随目标：物理底 ────────────────────────────────────────────
eq(resolveFollowTarget(1200, 600), 600, '跟随目标就是 scrollHeight - clientHeight，没有提前量')
eq(resolveFollowTarget(1200, 1200), 0, '内容比视口还短时目标为 0（不可负）')
eq(resolveFollowTarget(0, 600), 0, '空内容目标为 0')
eq(resolveFollowTarget(300, 600), 0, '内容不足一屏时贴顶')

// 旧实现会给目标额外留出 240px 的「提前量」，那 240px 就是可见留白。
// 这里确认新目标比旧目标更靠下（即视口更贴内容底）。
const oldTarget = Math.max(0, 1200 + 240 - 600)
const newTarget = resolveFollowTarget(1200, 600)
check(
  newTarget < oldTarget,
  `新目标（${newTarget}）必须比旧的「提前量目标」（${oldTarget}）更靠底 —— 差值就是被删掉的留白`
)

// ── 2. 布局 clamp 识别 ─────────────────────────────────────────────
// 内容缩短 120px，浏览器把 scrollTop 一起压低 120px ⇒ 布局 clamp，不是用户滚动。
check(
  isLayoutClamp({ scrollTop: 480, lastScrollTop: 600, scrollHeight: 1080, lastScrollHeight: 1200 }),
  '内容变矮 120px 且 scrollTop 同步退 120px ⇒ 布局 clamp'
)
// 内容没变，用户往上滚 ⇒ 不是 clamp。
check(
  !isLayoutClamp({ scrollTop: 480, lastScrollTop: 600, scrollHeight: 1200, lastScrollHeight: 1200 }),
  '内容没变、scrollTop 回退 ⇒ 用户真的滚上去了，不是 clamp'
)
// 内容变高，scrollTop 却退 ⇒ 用户往上滚。
check(
  !isLayoutClamp({ scrollTop: 400, lastScrollTop: 600, scrollHeight: 1400, lastScrollHeight: 1200 }),
  '内容长高而 scrollTop 回退 ⇒ 用户往上滚，不是 clamp'
)
// 容器变高（窗口拉大）也会导致 scrollTop 变小。
check(
  isLayoutClamp({ scrollTop: 300, lastScrollTop: 500, scrollHeight: 1500, lastScrollHeight: 1700 }),
  '内容变矮 200px 且 scrollTop 退 200px ⇒ clamp'
)
// 小幅出入（行高取整、虚拟行 translateY）仍算 clamp。
check(
  isLayoutClamp({ scrollTop: 494, lastScrollTop: 600, scrollHeight: 1094, lastScrollHeight: 1200 }),
  `回退量与缩短量差 ${LAYOUT_CLAMP_EPSILON}px 以内 ⇒ 仍算 clamp（取整误差）`
)
// 差值超出容差 ⇒ 不算。用户多滚了一屏，不能被吞掉。
check(
  !isLayoutClamp({ scrollTop: 300, lastScrollTop: 600, scrollHeight: 1100, lastScrollHeight: 1200 }),
  '回退 300px 而内容只缩 100px ⇒ 用户额外滚了 200px，不是 clamp'
)
// scrollTop 不变 ⇒ 永不 clamp。
check(
  !isLayoutClamp({ scrollTop: 600, lastScrollTop: 600, scrollHeight: 1000, lastScrollHeight: 1200 }),
  'scrollTop 没动就不算 clamp'
)
// scrollTop 变大（往下滚）⇒ 不是 clamp。
check(
  !isLayoutClamp({ scrollTop: 700, lastScrollTop: 600, scrollHeight: 1000, lastScrollHeight: 1200 }),
  'scrollTop 变大是往下滚，不是 clamp'
)
// 内容变高不算 clamp。
check(
  !isLayoutClamp({ scrollTop: 500, lastScrollTop: 600, scrollHeight: 1300, lastScrollHeight: 1200 }),
  '内容变高不会引发 clamp'
)

// ── 3. 夹取（2026-10-29 崩溃修复，回归项） ─────────────────────────
// 目标超范围时浏览器会 clamp，写入值与读回值必须一致，否则「已贴底」守卫永远判不成立。
eq(clampScrollTop(1000, 1200, 600), 600, '目标超出可滚范围时夹到 maxScrollTop')
eq(clampScrollTop(300, 1200, 600), 300, '范围内原样返回')
eq(clampScrollTop(-50, 1200, 600), 0, '负数夹到 0')
eq(clampScrollTop(100, 500, 600), 0, '内容不足一屏时夹到 0')

// 跟随目标本身也必须是夹过的 —— 写 1000 读回 760 会让守卫失效。
const clampedTarget = resolveFollowTarget(1200, 600)
eq(clampedTarget, clampScrollTop(clampedTarget, 1200, 600), '跟随目标已经是合法位置，再夹一次不变')
check(
  resolveFollowTarget(100, 600) === 0,
  '内容不足一屏：目标是 0，写进去读回来也是 0'
)

// ── 4. 是否还贴着底 ────────────────────────────────────────────────
check(shouldStayPinned(0), '距离 0 当然贴着底')
check(shouldStayPinned(BOTTOM_PIN_THRESHOLD), '刚好在阈值上仍算贴着')
check(!shouldStayPinned(BOTTOM_PIN_THRESHOLD + 1), '超出阈值就不算贴着')
check(!shouldStayPinned(Number.NaN), 'NaN 不认（未布局时的典型值）')
check(!shouldStayPinned(Number.POSITIVE_INFINITY), '无穷不认')
// 阈值应当容得下亚像素与行高取整，又远小于「一屏」。
check(BOTTOM_PIN_THRESHOLD >= 16, `阈值 ${BOTTOM_PIN_THRESHOLD} 要容得下取整误差，否则正常重排会被判成用户滚走`)
check(BOTTOM_PIN_THRESHOLD <= 80, `阈值 ${BOTTOM_PIN_THRESHOLD} 不能大到把「用户稍微往上读一点」也当成贴底`)

// ── 5. 幂等：纯函数不可能自激 ──────────────────────────────────────
// 同一次几何反复求值，结果必须恒定。旧的回收系统之所以能一秒抖几十次，正是因为它
// 的判定结果依赖内部状态（floor / lowSince / 冷却时间戳），每帧都不一样。
const geo = { scrollTop: 500, lastScrollTop: 620, scrollHeight: 1100, lastScrollHeight: 1220 }
const first = isLayoutClamp(geo)
for (let i = 0; i < 20; i += 1) {
  eq(isLayoutClamp(geo), first, '同一几何重复判 20 次结果不变（无隐藏状态）')
}
eq(resolveFollowTarget(2000, 700), resolveFollowTarget(2000, 700), '跟随目标无状态')
eq(shouldStayPinned(20), shouldStayPinned(20), '贴底判定无状态')

// ── 6. 自动折叠信号：只有自动折叠才发，订阅能取消 ──────────────────
// 老大 2026-12-03 10:53：「自动折叠的时候直接触发一次滚动到底部，手动折叠不用跟随」。
// 这条通道必须能确认三点：订阅真的收到、取消后不再收到、重复订阅不重复触发。
resetAutoCollapseListeners()
let received = 0
const unsubscribe = subscribeAutoCollapse(() => {
  received += 1
})
notifyAutoCollapse()
eq(received, 1, '订阅后收到一次通知')
unsubscribe()
notifyAutoCollapse()
eq(received, 1, '取消订阅后不再收到通知')

// 空订阅表时发信号不能报错（组件卸载顺序不确定）。
resetAutoCollapseListeners()
notifyAutoCollapse()
check(true, '无订阅者时发信号安全')

// 同一回调重复订阅两次 —— Set 语义下只算一个（避免重复触发两次滚动）。
resetAutoCollapseListeners()
let doubleCount = 0
const listener = (): void => {
  doubleCount += 1
}
const u1 = subscribeAutoCollapse(listener)
subscribeAutoCollapse(listener)
notifyAutoCollapse()
eq(doubleCount, 1, '同一函数订阅两次只触发一次（Set 去重）')
u1()

// 多个订阅者都要收到（外层过程块与将来可能的其他折叠点）。
resetAutoCollapseListeners()
let a = 0
let b = 0
const ua = subscribeAutoCollapse(() => {
  a += 1
})
const ub = subscribeAutoCollapse(() => {
  b += 1
})
notifyAutoCollapse()
eq(a, 1, '第一个订阅者收到')
eq(b, 1, '第二个订阅者收到')
ua()
ub()

// 结算时长应当略长于折叠动画（200ms），否则会贴到中间态上。
check(
  AUTO_COLLAPSE_SETTLE_MS > 200,
  `结算时长 ${AUTO_COLLAPSE_SETTLE_MS}ms 必须长过折叠动画 200ms`
)
check(
  AUTO_COLLAPSE_SETTLE_MS <= 500,
  `结算时长 ${AUTO_COLLAPSE_SETTLE_MS}ms 不能太长，否则用户等得住看出停顿`
)

// ── 7. T-583 底部预留高度：留白由**布局**提供，不进跟随算式 ──────────
// 老大 2026-12-04 10:31：「我希望贴的底是**有预留高度的底**，而不是真实的底。」
// 这条分水岭决定了它不会变成 T-566 删掉的 `gapTarget`（提前量 + 回收的第二动作）。
check(
  BOTTOM_RESERVE_DEFAULT_PX === 100,
  `默认预留量 ${BOTTOM_RESERVE_DEFAULT_PX}px = 老大 T-648 给的 100px`
)

// T-648：值可配（0 合法 = 贴真底），所以只钉「任意值都只整体下移」这条不变式。
const customReservePx = 300
 eq(
  resolveFollowTarget(1200 + customReservePx, 600),
  resolveFollowTarget(1200, 600) + customReservePx,
  '换成设置里的其它值，算式同样只整体下移'
)

// 预留加在内容高度上 ⇒ 跟随目标整体下移同样的量，算式本身不变。
const textBottom = 1200
eq(
  resolveFollowTarget(textBottom + BOTTOM_RESERVE_DEFAULT_PX, 600),
  resolveFollowTarget(textBottom, 600) + BOTTOM_RESERVE_DEFAULT_PX,
  '预留只让目标整体下移，不改变 target = scrollHeight - clientHeight 这个算式'
)

// 并且这块空白**真实存在**：视口底越过文字底 BOTTOM_RESERVE_DEFAULT_PX。
const withReserve = resolveFollowTarget(textBottom + BOTTOM_RESERVE_DEFAULT_PX, 600)
eq(
  textBottom - (withReserve + 600),
  -BOTTOM_RESERVE_DEFAULT_PX,
  `视口底停在文字底下方 ${BOTTOM_RESERVE_DEFAULT_PX}px 处 —— 这就是老大要的「预留高度的底」`
)

// 反证：同样的数值若写成「滚动目标里的提前量」（旧 gapTarget），会被 maxOffset 吃掉。
// 这个不等号就是「为什么必须改布局、不能改算式」的全部理由。
const asTargetGap = clampScrollTop(textBottom + BOTTOM_RESERVE_DEFAULT_PX - 600, textBottom, 600)
check(
  asTargetGap < withReserve,
  `把预留写进目标算式会被 clamp 吃成 ${asTargetGap}px（实际留白 0），写进内容高度才是 ${withReserve}px`
)

// 执行结束后 reserve = 0，退化为「贴真底」（老大 10:29）。
eq(
  resolveFollowTarget(textBottom + 0, 600),
  textBottom - 600,
  'reserve 归零时目标回到真底，不多留一分'
)

console.log(`T-566 贴底跟随契约：${checks} 项全部通过`)
