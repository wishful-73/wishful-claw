/**
 * T-611 — 折叠块内容盒的「贴底」判据。
 *
 * 老大原话（2026-12-08 15:20）：
 *
 * > 「极简模式 我们过程不是在 折叠区域的内容盒里面滚动么，贴底效果不佳，
 * >   跑着跑着就没有贴底了」
 *
 * ## 老实现错在哪
 *
 * `execution-process-block.tsx` 旧版是「靠 `children` 引用变化触发一次 `scrollTop = scrollHeight`，
 * 再用 `距离 < 24` 判用户有没有走」。两个缺口：
 *
 * 1. **内容长高不触发** —— 思考块 / 工具输出在自己的容器里流式增长，过程块这一层的 `children`
 *    引用不变，effect 不跑；
 * 2. **`距离 < 24` 在长高时必假** —— 盒子越长，距离越大，于是「长高触发的 onScroll」把
 *    `stickRef` 判成 false，之后永久不跟。这就是「跟一段就掉」。
 *
 * ## 本文件的判据（与 `scroll-follow.ts` 同一套口径，只是用在盒内）
 *
 * > 内容长高导致的距离变大**不是用户操作**；只有「`scrollHeight` 没变而距离变大」才是用户上滚。
 *
 * 也就是 `isLayoutClamp` 的逆向用法。**不要**再改回「距离 < 24」当跟随判据 —— 那个数在内容
 * 长高时必然为假，正是本单的成因。
 *
 * 纯函数、零 React / 零 DOM，与 `tests/stick-to-bottom` 跑同一份代码。
 */

import {
  BOTTOM_PIN_THRESHOLD,
  LAYOUT_CLAMP_EPSILON,
  resolveFollowTarget
} from '../MessageList/scroll-follow'

export interface StickGeometry {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

/** 视口底边离内容底多远（px）。负数（浏览器夹取后不应出现）按 0 算。 */
export function distanceFromBottom(geometry: StickGeometry): number {
  const distance = geometry.scrollHeight - geometry.scrollTop - geometry.clientHeight
  return distance > 0 ? distance : 0
}

/**
 * 跟随目标：**物理底**。
 *
 * 不带提前量、不带留白目标 —— 和主聊天窗同一个函数（T-566 删掉 `gapTarget` 的理由同样适用于盒内）。
 */
export function resolveStickTarget(geometry: StickGeometry): number {
  return resolveFollowTarget(geometry.scrollHeight, geometry.clientHeight)
}

export interface StickDecisionInput {
  /** 上一次判定完之后，是否还在跟随。 */
  sticking: boolean
  /** 上一次观测到的几何。首帧为 `null`（那时没有「变化」可比）。 */
  previous: StickGeometry | null
  /** 本次观测到的几何。 */
  current: StickGeometry
  threshold?: number
}

/**
 * 收到一次 `scroll` 事件后，是否还应当继续跟随。
 *
 * 三条规则，按顺序：
 *
 * 1. **已经贴底** → 跟。用户自己滚回底部，或内容长高后依然贴着底，都算；
 * 2. **本来就让位、现在离底还远** → 继续让位，不抢用户视线；
 * 3. **距离的增量不超过内容长高量** → 是长高顶远的，不是用户滚的 → 继续跟。
 *    超出的那部分才是用户真的往上滚了。
 *
 * 判定 3 是 T-611 的核心：它把「内容长高」和「用户上滚」分开，
 * 而旧实现只有一个绝对阈值，两者混淆。
 */
export function decideStickAfterScroll({
  sticking,
  previous,
  current,
  threshold = BOTTOM_PIN_THRESHOLD
}: StickDecisionInput): boolean {
  const distance = distanceFromBottom(current)

  // 1. 贴底就是跟。这也覆盖「用户手动滚回底部 → 重新跟随」。
  if (distance <= threshold) return true

  // 2. 已经让位了，用户没回到底部，就继续让位。
  if (!sticking) return false

  // 3. 没历史可比（首帧、或刚挂载）—— 保持原状。到这里 `sticking` 必为 true：
  //    这是「盒子刚展开、还没写过一次底」，不是用户跑去看上面的内容了。
  if (!previous) return true

  // 4. 距离是被长高顶出来的？（距离增量 ≤ 长高量 + 容差）
  {
    const grew = current.scrollHeight - previous.scrollHeight
    if (grew > 0 && distance - distanceFromBottom(previous) <= grew + LAYOUT_CLAMP_EPSILON) {
      return true
    }
  }

  // 5. 剩下的可能：内容没长高、用户往上滚了。
  return false
}
