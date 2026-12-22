// 一轮怎么结束的 → 展示文案（iter-40 S-210）。
//
// 这里只做「数据 → i18n 键」的纯映射，不 import IPC、不 import i18n 实例：渲染端
// 拿 `MessageMeta.runEnd`（worker 的 loop_end 事件落库下来的实测数据）喂进来，
// 未知 / 缺失就返回 null，由调用方决定兜底 —— 不编原因。

import type { MessageRunEndMeta } from '@renderer/lib/api/types'

export interface RunEndLabelDescriptor {
  key: string
  /** 语言包缺键时的兜底文案（与 zh 同文），避免界面露出裸 key。 */
  fallback: string
  params?: Record<string, string | number>
}

/**
 * 这些异常类型都算「链路断了」，而不是「服务商说不行」：
 * HTTP 层直接抛、连接被掐、流读到一半断了、超时（ProviderRetryPolicy 重试用尽后
 * 抛上来的就是这几个）。`ProviderHttpException` 不在此列 —— 它有状态码，单独判。
 */
const NETWORK_ERROR_TYPES = new Set([
  'HttpRequestException',
  'SocketException',
  'IOException',
  'WebException',
  'TaskCanceledException'
])

const TIMEOUT_ERROR_TYPE = 'TimeoutException'

function statusParams(statusCode: number): Record<string, string | number> {
  return { status: statusCode }
}

/**
 * 毫秒 → 「38 秒 / 42 分钟 / 1 小时 12 分钟」。
 *
 * 刻意不带小数（老大 2026-10-19 提过：耗时里的 `7.3s` 这种小数不要），
 * 也不显示「0 秒」这种噪音 —— 不足 1 秒一律算 1 秒。
 */
export function formatRunDuration(elapsedMs: number): string {
  const totalSeconds = Math.max(1, Math.round(elapsedMs / 1000))
  if (totalSeconds < 60) return `${totalSeconds} 秒`

  const totalMinutes = Math.round(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes} 分钟`

  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分钟`
}

/**
 * 撞轮次上限时的话。**有实测数据就说实测数据** —— 只报「到了迭代上限」等于没说：
 * 用户看不出是跑飞了还是任务本来就大（S-299）。
 *
 * 数据缺失（老消息 / worker 没带）就退回旧文案，不编造轮次和耗时。
 */
function describeMaxIterations(runEnd: MessageRunEndMeta): RunEndLabelDescriptor {
  const { iterations, elapsedMs, lastTool } = runEnd
  const hasStats =
    typeof iterations === 'number' && iterations > 0 &&
    typeof elapsedMs === 'number' && elapsedMs >= 0

  if (!hasStats) {
    return {
      key: 'assistantMessage.runEnd.maxIterations',
      fallback: '这一轮到了迭代上限，停在这里'
    }
  }

  const params: Record<string, string | number> = {
    iterations,
    duration: formatRunDuration(elapsedMs)
  }

  if (lastTool) {
    return {
      key: 'assistantMessage.runEnd.maxIterationsWithTool',
      fallback: `这一轮到了迭代上限（${iterations} 轮，${params.duration}），停在这里。最后一步：${lastTool}`,
      params: { ...params, tool: lastTool }
    }
  }

  return {
    key: 'assistantMessage.runEnd.maxIterationsWithStats',
    fallback: `这一轮到了迭代上限（${iterations} 轮，${params.duration}），停在这里`,
    params
  }
}

function describeError(runEnd: MessageRunEndMeta): RunEndLabelDescriptor | null {
  const { errorType, statusCode } = runEnd

  if (errorType === TIMEOUT_ERROR_TYPE) {
    return { key: 'assistantMessage.runEnd.timeout', fallback: '请求超时，这一轮中断了' }
  }
  if (errorType && NETWORK_ERROR_TYPES.has(errorType)) {
    return { key: 'assistantMessage.runEnd.network', fallback: '网络中断，这一轮没跑完' }
  }
  if (typeof statusCode === 'number') {
    // 502 / 504 是「没连上上游」被网关盖的章（provider 把 HttpRequestException 转成
    // retryable 502 的就是这条路），对用户来说是链路问题，不是服务商拒答。
    if (statusCode === 502 || statusCode === 504) {
      return {
        key: 'assistantMessage.runEnd.network',
        fallback: `网络中断（${statusCode}），这一轮没跑完`,
        params: statusParams(statusCode)
      }
    }
    if (statusCode === 401 || statusCode === 403) {
      return {
        key: 'assistantMessage.runEnd.auth',
        fallback: `服务商拒绝请求（${statusCode}）`,
        params: statusParams(statusCode)
      }
    }
    if (statusCode === 429) {
      return {
        key: 'assistantMessage.runEnd.rateLimited',
        fallback: `服务商限流（${statusCode}）`,
        params: statusParams(statusCode)
      }
    }
    if (statusCode >= 500) {
      return {
        key: 'assistantMessage.runEnd.providerError',
        fallback: `服务商返回错误（${statusCode}）`,
        params: statusParams(statusCode)
      }
    }
    return {
      key: 'assistantMessage.runEnd.rejected',
      fallback: `请求被拒绝（${statusCode}）`,
      params: statusParams(statusCode)
    }
  }
  return { key: 'assistantMessage.runEnd.error', fallback: '出错中断，详见上方错误信息' }
}

/**
 * 返回 null 表示**不该显示任何结束语**：正常跑完（completed）没什么可说的。
 * 老消息完全没有 runEnd ⇒ 也是 null，调用方自行回落到旧文案。
 */
export function resolveRunEndLabel(
  runEnd: MessageRunEndMeta | null | undefined
): RunEndLabelDescriptor | null {
  if (!runEnd || typeof runEnd.reason !== 'string') return null

  switch (runEnd.reason) {
    case 'completed':
      return null
    case 'user_cancelled':
      return { key: 'assistantMessage.runEnd.userCancelled', fallback: '你中止了这一轮' }
    case 'aborted':
      return { key: 'assistantMessage.runEnd.aborted', fallback: '这一轮被中断了' }
    case 'max_iterations':
      return describeMaxIterations(runEnd)
    case 'error':
      return describeError(runEnd)
    default:
      // Worker 以后加了新原因而这边还没跟上：照实报出原值，不假装是别的。
      return {
        key: 'assistantMessage.runEnd.stopped',
        fallback: `这一轮已结束（${runEnd.reason}）`,
        params: { reason: runEnd.reason }
      }
  }
}

/**
 * 压缩会把一条 assistant 消息劈成 `before` / `after` 两段，但 `meta.runEnd` 只有一份
 * —— 它记的是**整条消息**怎么收尾的，只属于末段。
 *
 * 前半截（`before`）这一轮并没有结束，读 runEnd 就是错报：中断那轮两段都会说
 * 「你中止了这一轮」，而前半截其实只是被压缩卡片截断了（S-210 验证期，2026-10-21）。
 * ⇒ 前半截一律拿不到 runEnd，由调用方显示「上下文已压缩，执行继续」。
 */
export function resolveFragmentRunEnd(
  runEnd: MessageRunEndMeta | null | undefined,
  fragmentPosition: 'before' | 'after' | 'insert-before' | 'insert-after' | undefined
): MessageRunEndMeta | null {
  if (fragmentPosition === 'before' || fragmentPosition === 'insert-before') return null
  return runEnd ?? null
}
