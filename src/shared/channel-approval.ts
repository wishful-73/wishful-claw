/**
 * 渠道审批的「回执用词」判据 —— 一处定义，两边共用。
 *
 * 为什么必须共用：同一句「同意」在两条链路上会被判读两次。
 * - 渲染端 `channel-shell-approval.ts` 用它决定**这句回复算不算审批结论**；
 * - host `auto-reply.ts` 用它决定**这条消息要不要绕过 run 串行队列**立刻投给渲染端。
 *
 * 两处各写一份词表时，改一边就有一边失效 —— 而失效的表现是「回了同意也没反应」，
 * 用户看不到任何报错（T-603 §3.1 就是这么卡住的）。
 *
 * 故意保持极窄：模糊的回复不算结论，宁可当成普通消息。`同意吗` / `yes please`
 * 这类都不是结论。
 */

/** 意思是「跑吧」。 */
const APPROVE_WORDS = new Set(['同意', '批准', '允许', '是', 'yes', 'y', 'ok', '1'])

/** 意思是「别跑」。 */
const REJECT_WORDS = new Set(['拒绝', '取消', '否', 'no', 'n', '0'])

/**
 * 只有句末标点/空白要忽略：手机输入法顺手带上「。」「！」很常见，
 * 那种情况仍然明显是一个结论。词中间夹字（`同意吗`）则不是。
 */
const TRAILING_NOISE = /[\s。．.！!？?、,，~～]+$/u

function normalize(content: string): string {
  // 先去首尾空白再切标点：` 同意。 ` 也要归一成 `同意`。
  return content.trim().toLowerCase().replace(TRAILING_NOISE, '').trim()
}

/**
 * 判读一句渠道消息是不是审批结论。
 *
 * @returns `true` = 同意，`false` = 拒绝，`null` = 不是结论（调用方必须当普通消息处理）
 */
export function parseShellApprovalVerdict(content: string): boolean | null {
  const text = normalize(content)
  if (!text) return null
  if (APPROVE_WORDS.has(text)) return true
  if (REJECT_WORDS.has(text)) return false
  return null
}
