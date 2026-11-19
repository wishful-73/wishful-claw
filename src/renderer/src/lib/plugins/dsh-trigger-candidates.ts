/**
 * T-398：把插件注册进来的补全源**真调起来** —— 收候选、归一化、超时兜底、回填文本。
 *
 * ## 契约从哪来（读的是实样本，不是想象）
 *
 * `dsh-composer-ease`（市场里的「便捷输入框」，dev 数据目录 `extensions/` 下就有它的 dist）
 * 在 `lib/client/70-input.js` 里这么用宿主：
 *
 * ```js
 * { trigger: '@', name: '便捷输入框', order: 50, showGroupTitle: true,
 *   candidates: (session, req) => fetchItems(req.query).then(items => items.map(...)),
 *   onPick: (pick) => ({ text: String(pick.candidate.name) }) }
 * ```
 *
 * 于是本模块钉死三件事（**都是插件侧真会写的样子**）：
 *
 * 1. `candidates(session, { query, position, signal })` —— 同步数组或 Promise 都收；
 *    候选形如 `{ name, label?, description?, hint? }`，`name` 是**回填用的真值**。
 * 2. `onPick({ candidate })` —— 返 `{ text }` / 字符串 / 空（空 = 只清掉触发器、不插字）。
 * 3. 单个源抛错或超时**不能拖死整张菜单**：坏掉的源记一笔，其它源照常出候选。
 *
 * 归一化只做一层：把候选变成本模块的行对象，`raw` 原样留着 —— 回填时原封不动交回插件，
 * 免得插件按自己的私有字段（`rescue` / `kind` 之类）判类型时对不上。
 */

import type { DshInputTriggerSource } from './dsh-input-triggers'

/** 一条候选（归一化后）。`raw` 是插件给的原始对象，回填时原样交回。 */
export interface DshTriggerCandidateRow {
  /** 稳定 key，宿主列表用。 */
  key: string
  /** 回填真值（`raw.name`）。 */
  name: string
  /** 展示用主文本，缺省等于 `name`。 */
  label: string
  description: string
  hint: string
  /** 这条候选来自哪个源（`source.name`，插件自己起的名字）。 */
  sourceName: string
  /** 插件原始候选对象。 */
  raw: Record<string, unknown>
}

/** 一个源给出的候选组。 */
export interface DshTriggerCandidateGroup {
  sourceName: string
  order: number
  showGroupTitle: boolean
  rows: DshTriggerCandidateRow[]
}

/** `candidates()` 的请求参数（dsh 的 `req`）。 */
export interface DshTriggerRequest {
  query: string
  position: 'leading' | 'inline'
  sessionId?: string | null
  /** 超时时掐断源自己的异步活（dsh 的 `req.signal`）。 */
  signal?: AbortSignal
}

export interface CollectTriggerCandidatesOptions {
  /** 单个源的超时。缺省见 `DEFAULT_CANDIDATE_TIMEOUT_MS`。 */
  timeoutMs?: number
  /** 会话对象，原样转给插件；我们没有会话句柄时传 `null`（插件普遍不看它）。 */
  session?: unknown
}

export interface CollectTriggerCandidatesResult {
  groups: DshTriggerCandidateGroup[]
  /** 超时被掐掉的源名。 */
  timedOut: string[]
  /** 抛错或返回非数组的源名。 */
  failed: string[]
}

/** 400ms：本地词表级插件够用，网络型源宁可先空着也别把菜单卡住。 */
export const DEFAULT_CANDIDATE_TIMEOUT_MS = 400

const EMPTY_RESULT: CollectTriggerCandidatesResult = Object.freeze({
  groups: Object.freeze([]) as unknown as DshTriggerCandidateGroup[],
  timedOut: Object.freeze([]) as unknown as string[],
  failed: Object.freeze([]) as unknown as string[]
})

/** 取某个 trigger（`'/'` / `'@'`）下的源，保持服务给的顺序（已按 order + 注册序排好）。 */
export function sourcesForTrigger(
  sources: readonly DshInputTriggerSource[],
  trigger: string
): DshInputTriggerSource[] {
  return sources.filter((item) => item.trigger === trigger)
}

function orderOf(source: DshInputTriggerSource): number {
  return typeof source.order === 'number' && Number.isFinite(source.order) ? source.order : 50
}

/** 插件候选 → 行对象。缺 `name` 的丢掉（没法回填的东西留在菜单里只会误导）。 */
export function candidateRowsOf(
  source: DshInputTriggerSource,
  raw: unknown
): DshTriggerCandidateRow[] {
  if (!Array.isArray(raw)) return []
  const rows: DshTriggerCandidateRow[] = []
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : ''
    if (name === '') continue
    const label = typeof record.label === 'string' && record.label !== '' ? record.label : name
    rows.push({
      key: `${source.trigger}\u0001${source.name}\u0001${index}\u0001${name}`,
      name,
      label,
      description: typeof record.description === 'string' ? record.description : '',
      hint: typeof record.hint === 'string' ? record.hint : '',
      sourceName: source.name,
      raw: record
    })
  }
  return rows
}

interface CallOutcome {
  rows?: unknown
  timedOut?: boolean
  failed?: boolean
}

/** 调一个源的 `candidates`：同步返回值、Promise、抛错、超时，四种都收口到 `CallOutcome`。 */
async function callCandidates(
  source: DshInputTriggerSource,
  request: DshTriggerRequest,
  session: unknown,
  timeoutMs: number
): Promise<CallOutcome> {
  const fn = source['candidates']
  if (typeof fn !== 'function') return { failed: true }

  const controller = new AbortController()
  const payload: DshTriggerRequest = { ...request, signal: controller.signal }
  let timer: ReturnType<typeof setTimeout> | null = null

  const timeout = new Promise<CallOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ timedOut: true })
    }, timeoutMs)
  })

  const run = (async (): Promise<CallOutcome> => {
    try {
      const value = await (fn as (s: unknown, r: unknown) => unknown).call(source, session, payload)
      return { rows: value }
    } catch {
      return { failed: true }
    }
  })()

  try {
    return await Promise.race([run, timeout])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * 收集一个 trigger 下所有源的候选。
 *
 * 分组保持服务给的顺序；`showGroupTitle === false` 的源由渲染侧决定要不要画组标题。
 * 全空时返回冻结的空结果 —— 方便调用方拿引用比较，不做无谓的重渲染。
 */
export async function collectTriggerCandidateGroups(
  sources: readonly DshInputTriggerSource[],
  trigger: string,
  request: DshTriggerRequest,
  options: CollectTriggerCandidatesOptions = {}
): Promise<CollectTriggerCandidatesResult> {
  const matched = sourcesForTrigger(sources, trigger)
  if (matched.length === 0) return EMPTY_RESULT

  const timeoutMs = options.timeoutMs ?? DEFAULT_CANDIDATE_TIMEOUT_MS
  const session = options.session ?? null
  const outcomes = await Promise.all(
    matched.map((source) => callCandidates(source, request, session, timeoutMs))
  )

  const groups: DshTriggerCandidateGroup[] = []
  const timedOut: string[] = []
  const failed: string[] = []

  matched.forEach((source, index) => {
    const outcome = outcomes[index] ?? {}
    if (outcome.timedOut) {
      timedOut.push(source.name)
      return
    }
    if (outcome.failed) {
      failed.push(source.name)
      return
    }
    const rows = candidateRowsOf(source, outcome.rows)
    if (rows.length === 0) return
    groups.push({
      sourceName: source.name,
      order: orderOf(source),
      showGroupTitle: source.showGroupTitle !== false,
      rows
    })
  })

  return { groups, timedOut, failed }
}

/** 把 `onPick` 的返回值收成「该插什么字」。空 = 什么都不插（只清掉触发器）。 */
export function pickResultText(result: unknown): string {
  if (typeof result === 'string') return result
  if (result !== null && typeof result === 'object') {
    const text = (result as Record<string, unknown>).text
    if (typeof text === 'string') return text
  }
  return ''
}

/**
 * 选中一条候选：调源的 `onPick({ candidate })`，拿回该插入的文本。
 *
 * 源没写 `onPick` 时按插件的本意兜底：插入候选的 `name`（dsh 的默认语义）。
 * 抛错时也回落到 `name` —— 插件自己的按钮点坏了，不该让用户连字都打不进去。
 */
export async function resolveTriggerPick(
  source: DshInputTriggerSource,
  row: DshTriggerCandidateRow,
  request: DshTriggerRequest
): Promise<string> {
  const fn = source['onPick']
  if (typeof fn !== 'function') return row.name
  try {
    const result = await (fn as (pick: unknown) => unknown).call(source, {
      candidate: row.raw,
      query: request.query,
      position: request.position
    })
    return pickResultText(result)
  } catch {
    return row.name
  }
}

/**
 * 把开头的 `trigger + query` 换成插件给的文本（dsh 的 `leading` 位置语义）。
 *
 * 只在「前置空白之后就是 trigger、且 trigger 到结尾之间没有空白」时动文本 —— 与
 * `getSlashCommandQuery` 的前提一致；不满足就原样返回，宁可什么都不做也不乱改用户输入。
 */
export function replaceLeadingTriggerToken(
  text: string,
  trigger: string,
  inserted: string
): string {
  const leading = text.length - text.trimStart().length
  const rest = text.slice(leading)
  if (!rest.startsWith(trigger)) return text
  if (/\s/.test(rest.slice(trigger.length))) return text
  return `${text.slice(0, leading)}${inserted}`
}
