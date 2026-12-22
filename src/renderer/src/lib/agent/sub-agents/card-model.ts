/*
 * 子 Agent 卡片的共享判据（T-658 审查整改）。
 *
 * 聊天窗 SubAgentCard 与右栏 SubAgentsPanel 两个适配器共用：标题取法、错误判定。
 * 纯函数，不读 store、不碰 React。
 */

export interface SubAgentTitleParams {
  descriptionText?: string | null
  promptText?: string | null
  displayName?: string | null
  name?: string | null
}

/** 描述 → prompt 首行 → displayName → name；只取首行并折叠空白，避免换行漏进标题。 */
export function resolveSubAgentTitle(params: SubAgentTitleParams): string {
  const description = params.descriptionText?.trim() ?? ''
  if (description) return description
  const firstLine = (params.promptText ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find(Boolean)
  if (firstLine) return firstLine.slice(0, 50)
  return params.displayName?.trim() || params.name?.trim() || ''
}

export interface SubAgentErrorParams {
  success?: boolean | null
  errorMessage?: string | null
  /** 聊天卡从历史工具结果里解出的错误标记。 */
  historicalError?: boolean
  endReason?: string | null
}

/** 两个适配器同源：success=false / 有错误文案 / 历史错误 / 迭代上限 / 中止，都按错误态算。 */
export function resolveSubAgentIsError(params: SubAgentErrorParams): boolean {
  return (
    params.success === false ||
    Boolean(params.errorMessage) ||
    Boolean(params.historicalError) ||
    params.endReason === 'max_iterations' ||
    params.endReason === 'aborted'
  )
}
