/**
 * T-566 — 贴底跟随的唯一判据。
 *
 * ## 为什么把旧实现整片删掉
 *
 * 老大的原话（2026-12-03 10:45）：
 *
 * > 「你说的跳和回收这些东西都是能接受的，不能接受的是一秒内几十次的跳动。
 * >   我们一直纠结的抖动不是回收问题，而是 1 秒内疯狂无效回收。」
 *
 * 旧实现（`scroll-watermark.ts` + `scroll-collapse-gate.ts`）的骨架是「每帧判一次
 * 「视口底边距内容底多远」，远了就回收、近了就补」，再用「下界只增不减」「偏低持续 48ms
 * 才认」「240ms 冷却窗」「两个补位定时器」四层延迟去压它的自激。四层延迟本身就是补偿，
 * 补偿意味着**主环路是错的**：判定依据（每秒变几十次的几何）和动作（写 scrollTop）在同一个
 * 频率上闭环，任何一层参数没调准就是极限环。
 *
 * 参照物 `Octopus`（`src/Octopus.App/...`）只有两件事：
 *
 * 1. 一个布尔 `IsPinnedToBottom`，靠 `BottomPinThreshold = 42.0` 维护；
 * 2. 一个动作 `ScrollToEnd()`，在 extent 变化且 `Math.Abs(e.ExtentDelta.Y) > 0.5` 时触发。
 *
 * 没有水位线、没有 gap 目标、没有回收。内容变矮时浏览器 clamp `scrollTop`，它也不去
 * 「补偿」—— 因为**贴底的正确含义是「视口底边贴着内容底」，不是「留白多少 px」**。
 *
 * ## 本文件给出的三件纯判定
 *
 * 1. `resolveFollowTarget` —— 跟随目标就一个：`scrollHeight - clientHeight`（夹进可滚范围）。
 * 2. `isLayoutClamp` —— **本次 `scrollTop` 回退是不是布局造成的**。这是「一折叠就永久失去
 *    跟随」的唯一防线：内容变矮 → 浏览器 clamp → `scrollTop` 变小 → 看起来像用户往上滚。
 *    不识别它，`isPinned` 就会被折叠动作本身踢成 false，之后再也不会跟随。
 * 3. `shouldStayPinned` —— 离底多近才算还贴着。
 *
 * 纯函数、零 React / DOM 依赖，与 `tests/scroll-follow` 跑同一份代码。
 */

/**
 * 离内容底小于这个距离（px）就算「贴着底」。
 *
 * 42 取自 Octopus 的 `BottomPinThreshold = 42.0` —— 它不是拍脑袋的数：高 DPI 下亚像素
 * 误差、行高取整、滚动条自身厚度加起来约 10~20px，再留一倍余量。比这个小，正常重排就会
 * 被判成「用户滚上去了」；比这个大，用户明明想读上方内容却还在跟随。
 */
export const BOTTOM_PIN_THRESHOLD = 42.0

/**
 * T-583 / T-648 — 流式期间的底部预留高度（px）的**默认值**。
 *
 * 老大 2026-12-04 10:31 的口径：
 *
 * > 「并不是说不需要贴底……我希望贴的底是**有预留高度的底**，而不是真实的底。」
 *
 * 原来是写死的 240。T-648（2026-12-14 15:06）改成可配置：**默认 100**
 * （老大原话「默认值100px 之类的」），实际值从设置项 `chatBottomReservePx` 读，
 * `0 = 贴真底`。执行结束后一律归零（老大 10:29：「执行结束后可以没有这种空白区域」）。
 *
 * ## 它不是旧实现里的 `gapTarget`
 *
 * T-566 删掉的那个 240px 是**目标算式里的提前量**（`realBottom + gap - clientHeight`），
 * 旁边还挂着一个「留白超过 `gapTarget + ε` 就回收」的第二动作 —— 一补一收就是 1 秒几十次抖动。
 *
 * 这里的预留由**布局**提供：内容区高度 = `totalSize + 本次预留值`。
 * `resolveFollowTarget` 一行不改，目标仍是「物理底」，仍然只有一个动作；
 * 只是这块内容比文字多出这一块空白，于是视口自然停在内容底上方。
 *
 * **改这个数只改观感，不改变任何跟随判据** —— 它是布局上的空白，不是滚动数学里的偏移量。
 */
export const BOTTOM_RESERVE_DEFAULT_PX = 100

/**
 * 判定「布局 clamp」时允许的误差（px）。
 *
 * 内容变矮 100px 时浏览器把 `scrollTop` 也压 100px，两者应当几乎相等；但行高取整、
 * `transform: translateY` 的虚拟行定位会带 1~6px 的出入。8px 足够容错，又远小于
 * 「用户真的往上滚一屏」的量级（几百 px），不会把真实滚动误判成 clamp。
 */
export const LAYOUT_CLAMP_EPSILON = 8

/**
 * 2026-10-29 崩溃修复（保留）：把目标滚动位置夹进可滚范围。
 *
 * 跟随时写出的目标 = `scrollHeight - clientHeight`。虚拟列表尾部行未挂载时（长文本流式的
 * 高频帧）`scrollHeight` 会短于目标，浏览器把写入值 clamp —— 写 1000 读回 760。若拿未夹取
 * 的值去比「已经贴底没有」，这道守卫永远判不成立：每帧都写 `scrollTop` → 派发 scroll 事件
 * → `setIsAtBottom` → layout effect → 再写。真机表现是渲染进程涨到 4.3GB（2026-10-29 17:20
 * `memory type=Tab ws=4360MB`），最后撞 React 的 50 层嵌套上限报
 * `Maximum update depth exceeded`。
 *
 * 夹取之后写进去与读回来一致，守卫恢复有效。可滚范围足够时它是 no-op。
 */
export function clampScrollTop(
  value: number,
  scrollHeight: number,
  clientHeight: number
): number {
  return Math.min(Math.max(0, value), Math.max(0, scrollHeight - clientHeight))
}

/**
 * 跟随目标：内容的物理最底部。**没有提前量、没有留白目标。**
 *
 * 旧实现的 `realBottom + gapTarget - clientHeight` 会把视口底边停在内容底**下方** 240px
 * 处，那 240px 就是老大看到的留白；留白涨过 `gapTarget + ε` 又触发「回收」，一补一收正是
 * 一秒内几十次跳动的来源。这里直接贴到最底，没有可振荡的余量。
 *
 * T-583 补一句：老大要的「预留高度的底」**不走这个函数**（见 `BOTTOM_RESERVE_DEFAULT_PX` 的注释）——
 * 那块空白在内容区的 `height` 里，所以「物理底」本身就比文字底高出一块。
 * 一旦把预留写回这个算式，就等于把 T-566 删掉的 `gapTarget` 又请回来了。
 */
export function resolveFollowTarget(scrollHeight: number, clientHeight: number): number {
  return clampScrollTop(Math.max(0, scrollHeight - clientHeight), scrollHeight, clientHeight)
}

export interface LayoutClampInput {
  /** 本次观测到的 `scrollTop`。 */
  scrollTop: number
  /** 上一次观测到的 `scrollTop`。 */
  lastScrollTop: number
  /** 本次观测到的 `scrollHeight`。 */
  scrollHeight: number
  /** 上一次观测到的 `scrollHeight`。 */
  lastScrollHeight: number
}

/**
 * 这次 `scrollTop` 的**回退**是不是布局（内容变矮 → 浏览器 clamp）造成的？
 *
 * 判据：回退量与内容缩短量**几乎相等**。
 *
 * - 内容变矮 120px、`scrollTop` 也退 120px ⇒ 浏览器 clamp，**不是用户滚动**；
 * - 内容没变、`scrollTop` 退 120px ⇒ 用户往上滚了；
 * - 内容长高、`scrollTop` 还退 ⇒ 用户往上滚了。
 *
 * `scrollHeight` 只取「变矮」方向：内容长高不会引发 clamp。
 *
 * 这条判据就是 Octopus `Math.Abs(e.ExtentDelta.Y) > 0.5` 的 DOM 版对应物 ——
 * DOM 的 scroll 事件不带 `ExtentDelta`，只能自己存上一次的几何来算。
 */
export function isLayoutClamp(input: LayoutClampInput): boolean {
  const drop = input.lastScrollTop - input.scrollTop
  if (drop <= 0) return false
  const extentDrop = input.lastScrollHeight - input.scrollHeight
  if (extentDrop <= 0) return false
  return Math.abs(drop - extentDrop) <= LAYOUT_CLAMP_EPSILON
}

/**
 * 离底这么近，还算「贴着底」吗？
 *
 * **只用来判「是否已经贴底」，不用来判「要不要回收」** —— 后者是本需求删掉的东西。
 * 流式中门限放宽到 `threshold`，静止态同理：贴在内容底部附近就该继续跟随，
 * 差几个像素不该被当成「用户走了」。
 */
export function shouldStayPinned(
  distanceFromBottom: number,
  threshold: number = BOTTOM_PIN_THRESHOLD
): boolean {
  if (!Number.isFinite(distanceFromBottom)) return false
  return distanceFromBottom <= threshold
}
