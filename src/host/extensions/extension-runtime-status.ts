/**
 * 扩展运行时的状态分级 —— T-385 刀 1。
 *
 * 从 `extension-js-runtime.ts` 拆出来（500 行门禁）：那边管的是「起容器、装工具、留句柄」，
 * 这边只管一件事 —— 把一堆观测值判成三档之一，并写出人话。
 *
 * ## 为什么必须分三档
 *
 * `error: boolean` / `error: string` 装不下这个区别：
 *
 *   ready   —— 能用，工具已经收割完了；
 *   waiting —— 依赖的服务还没到。**这是可恢复的**，服务一到 cordis 自己就把插件拉起来；
 *   failed  —— 真的坏了（模块不存在、语法错、装了个空的）；
 *   disabled —— T-448：用户在设置里关掉了。**不是错误**，所以不进 `errors[]`，
 *                它只是「不该被装载」—— 工具 / 路由 / 提示词片段 / 座位一个都不该占。
 *
 * 前两种在「当前工具数」上看一模一样（都是 0 个工具），只靠数量判会得出相反处置：
 * waiting 该去补依赖，failed 该去卸载重装。判错一次用户就白折腾一轮。
 */

export type ExtensionRuntimeStatus = 'ready' | 'waiting' | 'failed' | 'disabled'

/** cordis fiber 状态：0 = pending（inject 缺服务，等不到就不动），2 = 已生效（实测值）。 */
export const FIBER_PENDING = 0

/**
 * T-368：算出「插件声明要、但宿主没提供」的服务名。
 *
 * cordis 在 inject 缺服务时不抛 —— `await ctx.plugin()` 正常返回，fiber 停在 pending，
 * 于是不报错、不出工具、`errors` 也空，外观与「这插件本来就没工具」一模一样。
 *
 * 判据故意收窄成「pending **且** 找得出缺失项」：将来 cordis 添了别的状态值，
 * 这里不会跟着误报；而 inject 写成对象形态（`{fs: null}`，dsh-tool-fs 就是）也认得。
 */
export function pendingServices(
  fiber: unknown,
  provided: readonly string[] | ((name: string) => boolean)
): string[] {
  const target = fiber as { state?: unknown; inject?: unknown } | null | undefined
  if (target?.state !== FIBER_PENDING) return []
  const inject = target.inject
  const names = Array.isArray(inject)
    ? inject.filter((name): name is string => typeof name === 'string')
    : inject && typeof inject === 'object'
      ? Object.keys(inject)
      : []
  // 传函数 = 问容器「此刻真有这个服务吗」。启动顺序里 `webServer` / `connection`
  // 是**稍后**才挂上来的，拿一份静态名单去判只会把到得晚的依赖误报成「宿主不提供」。
  const has = typeof provided === 'function' ? provided : (name: string) => provided.includes(name)
  return names.filter((name) => !has(name))
}

/**
 * T-385：把四处分散的判定收成一处，顺序就是优先级。
 *
 * 「缺服务」排在「没注册工具」前面：插件在等依赖时当然一个工具也没有，
 * 这时候说它「装了没东西」是把可恢复的处境报成了坏掉，用户会去卸载而不是去补依赖。
 * 「真抛了异常」又排在最前 —— 那种情况下连 inject 都没解析出来，说等依赖是瞎猜。
 */
export function resolveRuntimeStatus(input: {
  failure: string | null
  waitingFor: readonly string[]
  provided: readonly string[]
  loadedPackages: readonly string[]
  toolCount: number
  /** T-407：只注册了 HTTP 路由、没有工具的 host 半，不算「装了没东西」。 */
  routeCount?: number
  /** T-445：只有浏览器半的 UI 插件（dsh 里合法形态，T-425 已能真跑），同样不算「装了没东西」。 */
  clientCount?: number
  /**
   * T-511 刀三：插件本体条目在官方 Loader 上已经是 active。
   *
   * 条目就是插件本身 —— Loader 把它跑到 active，说明依赖齐、`apply` 跑完了。
   * 这也是 dsh 自己的口径（它从不判「插件有没有产出」）。而路由总数的账是**进程级**的：
   * 树在 `ensureRuntime` 之前就把插件 apply 完了，按插件取前后差值恒为 0，
   * 继续拿它判只会把「注册了 63 条」的插件报成「什么都没干」。
   */
  entryActive?: boolean
}): { status: ExtensionRuntimeStatus; error: string | null } {
  if (input.failure) return { status: 'failed', error: input.failure }
  if (input.entryActive === true) return { status: 'ready', error: null }
  if (input.waitingFor.length > 0) {
    const waiting = [...new Set(input.waitingFor)]
    return {
      status: 'waiting',
      error: `插件 ${input.loadedPackages.join(', ')} 依赖未提供的服务：${waiting.join(', ')}（宿主只提供 ${input.provided.join('/')}）`
    }
  }
  if (input.toolCount === 0 && (input.routeCount ?? 0) === 0 && (input.clientCount ?? 0) === 0) {
    return {
      status: 'failed',
      // T-445：说清查过哪三面 —— 只说「没注册工具」会让 UI-only 插件看起来像坏了。
      error: `插件 ${input.loadedPackages.join(', ')} 加载成功但没注册工具、路由，也没有浏览器半`
    }
  }
  return { status: 'ready', error: null }
}
