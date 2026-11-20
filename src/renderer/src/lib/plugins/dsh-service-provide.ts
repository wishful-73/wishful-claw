/**
 * T-435 刀 A：渲染侧的**服务图** —— 插件 `ctx.provide(name, value)` 落在这张表里。
 *
 * ## 为什么以前不给
 *
 * T-385 的裁定是「没有服务图就不假装支持」：`ctx.provide` 一律抛错。这条对**拿它当装饰**的
 * 插件是安全的，但官方市场插件（`dshmarket`）第一句就是这个 ——
 *
 * ```js
 * if (typeof ctx.provide === "function") ctx.provide("market", marketControl)
 * ```
 *
 * 它探到 `provide` 存在（我们的门面把它当函数返回了），调用即抛，`apply` 当场崩，
 * 于是 `[dsh-market] mounting failed`，市场界面整块没了。所以「不给」这件事在真实插件面前
 * 反而更糟：**要么真给，要么让它连函数都摸不到**。这里选真给。
 *
 * ## 语义照 cordis 抄（`vendor/cordis/src/reflect.ts`）
 *
 * - `provide(name, value)` 注册，返回 disposer；撤销后依赖方应该被唤醒；
 * - **同名只能有一个 owner**：cordis 抛 `service "x" has been registered at <fiber>`，
 *   这里抛人话并点名两个插件 —— 重名静默覆盖会让「我装了两个市场，谁在画」变成悬案；
 * - 同一插件重复注册同名服务 = 重装/热更，允许覆盖（先撤旧的）；
 * - 可选的可用性谓词（cordis 的 `Service.check`）：为假时对外表现为「没有这个服务」。
 *
 * 与宿主自己那份服务（`sharedDshServices()`）的关系：**宿主优先**。插件不能靠同名 `provide`
 * 顶掉宿主的 `locale` / `theme` / `remote` —— 那是供应侧，插件是消费侧。
 */

export interface ProvidedServiceEntry {
  name: string
  value: unknown
  pluginId: string
  /** cordis 的可用性谓词：假 ⇒ 对外当作没有这个服务。 */
  check?: () => boolean
}

const provided = new Map<string, ProvidedServiceEntry>()
const listeners = new Set<() => void>()
let revision = 0

function publish(): void {
  revision += 1
  for (const listener of [...listeners]) listener()
}

/** 注册一个服务；返回撤销函数（幂等）。同名不同 owner 抛错。 */
export function provideDshService(
  pluginId: string,
  name: string,
  value: unknown,
  check?: () => boolean
): () => void {
  const existing = provided.get(name)
  if (existing !== undefined && existing.pluginId !== pluginId) {
    throw new Error(
      `[plugin:${pluginId}] 服务 "${name}" 已经被插件 ${existing.pluginId} 提供，` +
        'cordis 里同名服务只能有一个 owner —— 请换个名字，或者先停用那一个。'
    )
  }
  provided.set(name, { name, value, pluginId, ...(check === undefined ? {} : { check }) })
  publish()

  let disposed = false
  return (): void => {
    if (disposed) return
    disposed = true
    const current = provided.get(name)
    if (current === undefined) return
    // 已经被同插件的新一次 provide 顶掉时，别把新的那份撤了。
    if (current.pluginId === pluginId && current.value === value) {
      provided.delete(name)
      publish()
    }
  }
}

/**
 * 读一个插件提供的服务。
 *
 * 谓词为假时返回 `undefined`（cordis 里依赖方会因此挂起等待），而不是返回一个「半活」的值。
 */
export function resolveProvidedDshService(name: string): unknown {
  const entry = provided.get(name)
  if (entry === undefined) return undefined
  if (entry.check !== undefined) {
    try {
      if (!entry.check()) return undefined
    } catch {
      // 谓词自己炸了：当成「不可用」，而不是把读取方的 apply 一起带下去。
      return undefined
    }
  }
  return entry.value
}

/** 插件卸载兜底：它常常不保存 provide 返回的 disposer（与主题/样式的处理同一口径）。 */
export function disposeDshProvidedServices(pluginId: string): void {
  let changed = false
  for (const [name, entry] of [...provided]) {
    if (entry.pluginId !== pluginId) continue
    provided.delete(name)
    changed = true
  }
  if (changed) publish()
}

/** 谁在提供哪些服务（`ctx.inject` 唤醒与诊断用）。 */
export function providedDshServiceNames(): string[] {
  return [...provided.keys()]
}

/** 插件归属（诊断：这个服务是谁挂的）。 */
export function providedDshServiceOwner(name: string): string | undefined {
  return provided.get(name)?.pluginId
}

/** `useSyncExternalStore` 的快照只能是稳定标量 —— 与投影表同一口径。 */
export function dshProvidedRevision(): number {
  return revision
}

export function subscribeDshProvided(listener: () => void): () => void {
  listeners.add(listener)
  return (): void => {
    listeners.delete(listener)
  }
}

/** 测试用：清空（不动 revision，否则快照会跳）。 */
export function resetProvidedDshServices(): void {
  provided.clear()
}
