/**
 * T-398 · `/` 菜单的插件候选来源。
 *
 * 只干一件事：把全局 `inputTriggers` 服务里 `trigger === '/'` 的源，按当前 query 收成组，
 * 交给 composer 的 `/` 弹层渲染。选择、超时、归一化都在
 * `lib/plugins/dsh-trigger-candidates.ts` 里，这一层只负责「什么时候收、收完怎么存」。
 *
 * 三条约束（都是踩过的）：
 * - **不许抖动**：query 每敲一个字都收一次，但 120ms 内的连续输入只收最后一次；
 * - **不许旧结果盖新结果**：每次请求带序号，回来时序号不是最新的一律丢弃；
 * - **没有源就什么都不做**：`trigger === '/'` 的源一个都没有时不订阅、不发请求，
 *   `/` 菜单完全保持 T-398 之前的样子（插件没装的人看不出任何变化）。
 */

import * as React from 'react'

import { sharedDshInputTriggers } from '@renderer/lib/plugins/dsh-client-runtime'
import type { DshInputTriggerSource } from '@renderer/lib/plugins/dsh-input-triggers'
import {
  collectTriggerCandidateGroups,
  resolveTriggerPick,
  sourcesForTrigger,
  type DshTriggerCandidateGroup,
  type DshTriggerCandidateRow,
  type DshTriggerRequest
} from '@renderer/lib/plugins/dsh-trigger-candidates'

/** 输入停顿多久才去问插件。 */
const QUERY_DEBOUNCE_MS = 120

export interface UseDshTriggerCandidatesResult {
  groups: DshTriggerCandidateGroup[]
  loading: boolean
  /** 有源超时（渲染侧只用来给一句提示，不当错误）。 */
  timedOut: string[]
  /** `/` 下有没有插件源 —— 没装任何补全插件时整条链是死的。 */
  hasSources: boolean
  /** 选中一条：拿到该插入的文本（插件自己决定）。源找不到时回落到候选名。 */
  pick: (row: DshTriggerCandidateRow) => Promise<string>
}

const EMPTY_GROUPS: DshTriggerCandidateGroup[] = []
const EMPTY_NAMES: string[] = []

/**
 * @param trigger `'/'`（`@` 的文件菜单并进同一张表，见 T-398 §七）
 * @param query 触发器之后的文本；`null` 表示菜单没开
 * @param position 触发器在行首（`/`）还是行中（`@`）—— 插件靠它决定候选范围
 */
export function useDshTriggerCandidates(
  trigger: string,
  query: string | null,
  position: DshTriggerRequest['position'] = 'leading'
): UseDshTriggerCandidatesResult {
  const [sources, setSources] = React.useState<readonly DshInputTriggerSource[]>(() =>
    sharedDshInputTriggers().listSources()
  )
  const [groups, setGroups] = React.useState<DshTriggerCandidateGroup[]>(EMPTY_GROUPS)
  const [loading, setLoading] = React.useState(false)
  const [timedOut, setTimedOut] = React.useState<string[]>(EMPTY_NAMES)
  const seqRef = React.useRef(0)

  // 源集合变了（插件装上/卸掉）就跟着换 —— 服务是单例，源归插件所有。
  React.useEffect(() => {
    const service = sharedDshInputTriggers()
    setSources(service.listSources())
    return service.subscribe(() => setSources(service.listSources()))
  }, [])

  const matched = React.useMemo(() => sourcesForTrigger(sources, trigger), [sources, trigger])
  const hasSources = matched.length > 0

  React.useEffect(() => {
    if (query === null || !hasSources) {
      seqRef.current += 1
      setGroups(EMPTY_GROUPS)
      setTimedOut(EMPTY_NAMES)
      setLoading(false)
      return
    }

    const seq = seqRef.current + 1
    seqRef.current = seq
    setLoading(true)

    const request: DshTriggerRequest = { query, position }
    const timer = setTimeout(() => {
      void collectTriggerCandidateGroups(matched, trigger, request).then((result) => {
        if (seqRef.current !== seq) return
        setGroups(result.groups)
        setTimedOut(result.timedOut)
        setLoading(false)
      })
    }, QUERY_DEBOUNCE_MS)

    return () => clearTimeout(timer)
  }, [hasSources, matched, position, query, trigger])

  const pick = React.useCallback(
    async (row: DshTriggerCandidateRow): Promise<string> => {
      const source = matched.find((item) => item.name === row.sourceName)
      if (!source) return row.name
      return resolveTriggerPick(source, row, { query: query ?? '', position })
    },
    [matched, position, query]
  )

  return { groups, loading, timedOut, hasSources, pick }
}
