/**
 * T-689：官方 `webserver/index-inject` 注入表的页面侧解释器。
 *
 * 上游 `packages/client/web/src/apply-injections.ts` 的壳内等价物：注入表由宿主
 * `/dsh-startup/index-injections` 现取，按行序执行。静态壳页面没有服务器渲染的
 * index.html，所以 `script` / `style` / `html` 在这里直接落到 DOM；`script-src`
 * 仍走同源 URL 加载（壳的 wishful 协议会把它转给插件出口）。
 */

export type IndexInjectionPlacement = 'head' | 'body'

export type IndexInjection =
  | { kind: 'global'; name: string; value: unknown }
  | { kind: 'script'; placement: IndexInjectionPlacement; text: string }
  | { kind: 'script-src'; placement: IndexInjectionPlacement; src: string }
  | { kind: 'script-preload'; src: string }
  | { kind: 'style'; text: string }
  | { kind: 'html'; placement: IndexInjectionPlacement; html: string }

/** 宿主侧 `extension-index-injections.ts` 注册的同名路由。 */
export const INDEX_INJECTIONS_PATH = '/dsh-startup/index-injections'

/** 主窗口首帧前最多等注入表多久；超时照常渲染，不能把壳拖成白屏。 */
export const INDEX_INJECTIONS_WAIT_MS = 3000
const RETRY_MS = 200
const REQUEST_TIMEOUT_MS = 1000
const BACKGROUND_RETRY_MS = 1500
const BACKGROUND_RETRY_BUDGET_MS = 120_000

function assertNever(row: never): never {
  throw new Error(`index injection: unknown row ${JSON.stringify(row)}`)
}

/** 默认 `script-src` 装载：创建同源 script，等 load / error，成功后保留节点（简中测试会查它）。 */
export function loadIndexInjectionScript(src: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const el = document.createElement('script')
    el.src = src
    el.addEventListener(
      'load',
      () => {
        resolve()
      },
      { once: true }
    )
    el.addEventListener(
      'error',
      () => {
        el.remove()
        reject(new Error(`index injection: failed to load ${src}`))
      },
      { once: true }
    )
    document.head.append(el)
  })
}

/**
 * 按表序执行每一行（与上游完全同序）。
 *
 * `script-src` 会等待脚本加载完再继续下一行，保证后续行读到它写入的全局。
 * 未知行按上游抛错，由启动层捕获并降级，不能静默跳过打乱顺序。
 */
export async function applyIndexInjections(
  rows: readonly IndexInjection[],
  loadScript: (src: string) => Promise<void> = loadIndexInjectionScript
): Promise<void> {
  for (const row of rows) {
    switch (row.kind) {
      case 'global':
        ;(globalThis as Record<string, unknown>)[row.name] = row.value
        break
      case 'script': {
        const el = document.createElement('script')
        el.textContent = row.text
        ;(row.placement === 'head' ? document.head : document.body).append(el)
        break
      }
      case 'script-src':
        await loadScript(row.src)
        break
      case 'script-preload':
        // 本壳的 script-src 走真实 DOM 加载；preload 只是提示行，不做额外请求。
        break
      case 'style': {
        const el = document.createElement('style')
        el.textContent = row.text
        document.head.append(el)
        break
      }
      case 'html':
        ;(row.placement === 'head' ? document.head : document.body).insertAdjacentHTML(
          'beforeend',
          row.html
        )
        break
      default:
        assertNever(row)
    }
  }
}

/**
 * T-692：已应用过的注入行快照（行键 → 出现次数）。
 *
 * 宿主每轮给的都是全量快照（`collectIndexInjections`）。装/启/卸插件后重取只补
 * 「表里比已应用多出来」的行：已有行不重放（脚本会重复执行、元素会重复插）；
 * 表缩小时计数跟着回落，插件卸了重装那一行能再应用一次。
 */
let appliedRowCounts = new Map<string, number>()

function diffNewRows(rows: readonly IndexInjection[]): {
  added: IndexInjection[]
  counts: Map<string, number>
} {
  const seen = new Map<string, number>()
  const counts = new Map<string, number>()
  const added: IndexInjection[] = []
  for (const row of rows) {
    const key = JSON.stringify(row)
    const occurrence = (seen.get(key) ?? 0) + 1
    seen.set(key, occurrence)
    counts.set(key, occurrence)
    if (occurrence > (appliedRowCounts.get(key) ?? 0)) added.push(row)
  }
  return { added, counts }
}

let applyQueue: Promise<unknown> = Promise.resolve()

/** 串行化「比对 + 应用 + 记账」，避免两次刷新交错把同一行应用两遍。 */
function serializeApply<T>(task: () => Promise<T>): Promise<T> {
  const run = applyQueue.then(task, task)
  applyQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/**
 * 按全量快照做增量应用：只执行表里新增的行，返回本次应用的行数。
 * 应用到一半出错时不更新记账 —— 下一次重取会把没应用成的行再补一遍。
 */
export function applyRowsIncremental(rows: readonly IndexInjection[]): Promise<number> {
  return serializeApply(async () => {
    const { added, counts } = diffNewRows(rows)
    if (added.length > 0) await applyIndexInjections(added)
    appliedRowCounts = counts
    return added.length
  })
}

/**
 * T-692：安装/启用/卸载插件（`extension:state-changed`）后重取注入表并只补新增行。
 * 返回本次应用的行数；重取失败会抛出，由调用方决定怎么提示。
 */
export async function refreshIndexInjections(): Promise<number> {
  const rows = await fetchRowsWithTimeout()
  return await applyRowsIncremental(rows)
}

interface IndexInjectionPayload {
  ok?: boolean
  rows?: unknown
  error?: string
}

async function fetchRowsOnce(signal: AbortSignal): Promise<IndexInjection[]> {
  const response = await fetch(INDEX_INJECTIONS_PATH, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const payload = (await response.json()) as IndexInjectionPayload | null
  if (!payload || payload.ok !== true || !Array.isArray(payload.rows)) {
    throw new Error(payload?.error ?? '响应里没有注入表')
  }
  return payload.rows as IndexInjection[]
}

async function fetchRowsWithTimeout(): Promise<IndexInjection[]> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    return await fetchRowsOnce(controller.signal)
  } finally {
    window.clearTimeout(timer)
  }
}

/**
 * 拉注入表并应用。空表也是一次成功（没有插件推注入，不必重试）。
 * 重试到 `waitMs` 结束；路由还没注册 / sidecar 未就绪时的 404、503 都算可重试。
 */
export async function runIndexInjectionBoot(waitMs = INDEX_INJECTIONS_WAIT_MS): Promise<boolean> {
  const deadline = Date.now() + waitMs
  let lastError: unknown = null
  for (;;) {
    try {
      const rows = await fetchRowsWithTimeout()
      const added = await applyRowsIncremental(rows)
      if (added > 0) console.info(`[index-injections] 已应用 ${added} 行注入`)
      return true
    } catch (error) {
      lastError = error
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(RETRY_MS, remaining)))
    }
  }
  console.warn(
    '[index-injections] 首屏等待超时，改后台重试：',
    lastError instanceof Error ? lastError.message : String(lastError)
  )
  return false
}

export interface BackgroundRetryOptions {
  delayMs?: number
  timeoutMs?: number
  /** 测试用：完成后回调，正常启动不传。 */
  onSettled?: (applied: boolean) => void
}

/**
 * 首屏没等到注入表时在后台继续取（侧车 / vendor 路由晚于首屏就绪）。
 * 只应用非空表一次；空表视为插件还没装载完，继续等到预算耗尽。
 * 返回取消函数。
 */
export function retryIndexInjectionsInBackground(options: BackgroundRetryOptions = {}): () => void {
  const delayMs = options.delayMs ?? BACKGROUND_RETRY_MS
  const deadline = Date.now() + (options.timeoutMs ?? BACKGROUND_RETRY_BUDGET_MS)
  let cancelled = false
  let timer: number | null = null

  const scheduleNext = (): void => {
    if (cancelled || Date.now() >= deadline) {
      options.onSettled?.(false)
      return
    }
    timer = window.setTimeout(() => {
      void tick()
    }, delayMs)
  }

  const tick = async (): Promise<void> => {
    if (cancelled) return
    let rows: IndexInjection[]
    try {
      rows = await fetchRowsWithTimeout()
    } catch {
      scheduleNext()
      return
    }
    if (cancelled) return
    if (rows.length === 0) {
      scheduleNext()
      return
    }
    try {
      const added = await applyRowsIncremental(rows)
      if (added > 0) console.info(`[index-injections] 后台补应用 ${added} 行注入`)
      options.onSettled?.(true)
    } catch (error) {
      console.warn(
        '[index-injections] 后台应用失败：',
        error instanceof Error ? error.message : String(error)
      )
      options.onSettled?.(false)
    }
  }

  scheduleNext()
  return () => {
    cancelled = true
    if (timer !== null) window.clearTimeout(timer)
  }
}
