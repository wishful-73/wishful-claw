/**
 * T-626-105：`contextMenus` 服务 —— 菜单贡献注册 / 解析 / 开合。
 *
 * 上游 `packages/client/ui-context-menu` 的 `ContextMenus` 面（`registry.ts` + `types.ts`）：
 *
 * - `register(contribution)`：按 `target`（目标类别 key，如 `session` / `file` / `directory` / `url` /
 *   `image` / `tab`，第三方可自己扩）登记贡献；`resolve(target, signal)` 返回 `MenuAction[]`（可异步）；
 * - `resolve(target)`：独立解析一个 target，拿到 `source`（展示项快照）/ `select(id)` / `dispose()`；
 * - `open(target, point, options)` / `close()`：共享弹层当前状态（`active` / `opener`）；
 * - `notify(text, success)`：弹层外的反馈（接宿主 toast）。
 *
 * ## 我们做到哪（如实说，别当完整）
 *
 * 服务面是真的：登记、解析、选单（`select` 跑 `run()`）、每条贡献的 `observe` 重算、
 * 释放（`dispose` / `close`）都按上游语义跑。**没做的是弹层 UI** —— 壳里还没有画
 * 右键菜单的 overlay 组件，所以 `open()` 只记「现在开着哪个 target」，屏幕上不出现菜单。
 * 等有插件真用 `contextMenu.button` / `open()` 去弹菜单时，再把 overlay 挂到
 * `shell.overlay` 座位（走 T-626 座位台账），这里不假装有。
 *
 * 与上游的简化：
 * - 没做 `resolutionTimeoutMs`（异步贡献不超时取消；`close()` / `dispose()` 照样 abort）；
 * - 没做「同一 target 4px 内重复手势关掉」这点（没有弹层，没手势可言）。
 */

import { createDshStore, type DshObservableSnapshot } from './dsh-observable'

export interface DshContextMenuTarget {
  readonly kind: string
  readonly value: unknown
}

export interface DshMenuPoint {
  readonly x: number
  readonly y: number
}

/** 贡献返回的动作：`run` 是回调，展示字段给 `MenuActionView`。 */
export interface DshMenuAction {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly icon?: unknown
  readonly children?: readonly DshMenuAction[]
  readonly run?: () => void | Promise<void>
  readonly failureLabel?: string
}

/** 展示项（回调剥掉，id 变成 `<贡献id>/<动作id>` 的路径，与上游一致）。 */
export interface DshMenuActionView {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly icon?: unknown
  readonly children?: readonly DshMenuActionView[]
}

export interface DshMenuContribution {
  readonly id: string
  readonly target: string
  readonly order?: number
  observe?(target: unknown): readonly DshObservableSnapshot<unknown>[]
  resolve(target: unknown, signal: AbortSignal): readonly DshMenuAction[] | Promise<readonly DshMenuAction[]>
}

export interface DshMenuResolution {
  readonly source: DshObservableSnapshot<readonly DshMenuActionView[]>
  readonly ready: Promise<void>
  select(id: string): void
  dispose(): void
}

export interface DshContextMenusService {
  readonly active: DshObservableSnapshot<DshContextMenuTarget | null>
  readonly opener: DshObservableSnapshot<string | null>
  readonly registeredKinds: DshObservableSnapshot<readonly string[]>
  register(contribution: DshMenuContribution): () => void
  open(target: DshContextMenuTarget, point?: DshMenuPoint, options?: { readonly opener?: string }): void
  resolve(target: DshContextMenuTarget): DshMenuResolution
  close(): void
  notify(text: string, success?: boolean): void
}

interface Provider {
  readonly id: string
  readonly target: string
  readonly order: number
  readonly lifetime: AbortController
  readonly observe: DshMenuContribution['observe']
  readonly resolve: DshMenuContribution['resolve']
}

function isThenable<T>(value: unknown): value is Promise<T> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function'
}

export interface DshContextMenusOptions {
  /** `notify(text, success)` 落点（宿主接 toast）。没给就记 console。 */
  notify?: (text: string, success: boolean) => void
  /** 异步贡献的解决结果只用来记日志用；没给就 console。 */
  log?: (message: string, error?: unknown) => void
}

export function createDshContextMenus(options: DshContextMenusOptions = {}): DshContextMenusService {
  const report = options.notify ?? ((text: string, success: boolean) => console.info(`[contextMenus]${success ? '' : '失败：'} ${text}`))
  const log = options.log ?? ((message: string, error?: unknown) => console.warn(`[contextMenus] ${message}`, error ?? ''))

  const providers = new Map<string, Provider>()
  const occurrences = new Set<() => void>()
  const kindsStore = createDshStore<readonly string[]>([])
  const activeStore = createDshStore<DshContextMenuTarget | null>(null)
  const openerStore = createDshStore<string | null>(null)
  let shared: { resolution: DshMenuResolution; dismiss: () => void } | null = null
  let disposed = false

  const publishKinds = (): void => {
    const kinds = [...new Set([...providers.values()].map((provider) => provider.target))].sort()
    const previous = kindsStore.getSnapshot()
    if (kinds.length === previous.length && kinds.every((kind, index) => kind === previous[index])) return
    kindsStore.set(kinds)
  }

  const requireOpenable = (): void => {
    if (disposed) throw new Error('contextMenus 已释放')
  }

  const notify: DshContextMenusService['notify'] = (text, success = false) => {
    if (disposed) return
    report(String(text), success)
  }

  const resolve: DshContextMenusService['resolve'] = (target) => {
    requireOpenable()
    if (typeof target?.kind !== 'string') {
      throw new Error('contextMenus.resolve: target 需要 { kind, value }')
    }
    const lifetime = new AbortController()
    const source = createDshStore<readonly DshMenuActionView[]>([])
    const callbacks = new Map<string, { provider: Provider; action: DshMenuAction }>()
    const viewsByProvider = new Map<Provider, readonly DshMenuActionView[]>()
    const subscriptions: Array<() => void> = []
    const matching = [...providers.values()]
      .filter((provider) => provider.target === target.kind && !provider.lifetime.signal.aborted)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

    const refresh = (): void => {
      if (lifetime.signal.aborted) return
      source.set(
        matching.flatMap((provider) =>
          provider.lifetime.signal.aborted ? [] : (viewsByProvider.get(provider) ?? [])
        )
      )
    }

    const accept = (provider: Provider, actions: readonly DshMenuAction[]): void => {
      if (lifetime.signal.aborted || provider.lifetime.signal.aborted) return
      const prefix = `${encodeURIComponent(provider.id)}/`
      for (const key of [...callbacks.keys()]) if (key.startsWith(prefix)) callbacks.delete(key)
      const project = (action: DshMenuAction, parent: string): DshMenuActionView => {
        const id = `${parent}/${encodeURIComponent(action.id)}`
        callbacks.set(id, { provider, action })
        const { run: _run, failureLabel: _failureLabel, children, ...view } = action
        return {
          ...view,
          id,
          ...(children === undefined ? {} : { children: children.map((child) => project(child, id)) })
        }
      }
      viewsByProvider.set(
        provider,
        actions.map((action) => project(action, encodeURIComponent(provider.id)))
      )
      refresh()
    }

    const settle: Promise<void>[] = []
    for (const provider of matching) {
      const signal = AbortSignal.any([lifetime.signal, provider.lifetime.signal])
      const prepare = (): void => {
        if (signal.aborted) return
        try {
          const result = provider.resolve(target.value, signal)
          if (isThenable<readonly DshMenuAction[]>(result)) {
            settle.push(
              Promise.resolve(result)
                .then((actions) => {
                  if (!signal.aborted) accept(provider, actions)
                })
                .catch((error: unknown) => {
                  if (!signal.aborted) log(`贡献 "${provider.id}" 异步解析失败`, error)
                })
            )
          } else {
            accept(provider, result)
          }
        } catch (error) {
          if (!signal.aborted) log(`贡献 "${provider.id}" 解析时抛了`, error)
        }
      }
      try {
        for (const observed of provider.observe?.(target.value) ?? []) {
          subscriptions.push(observed.subscribe(prepare))
        }
      } catch (error) {
        log(`贡献 "${provider.id}" 的 observe 抛了`, error)
      }
      prepare()
    }

    const disposeResolution = (): void => {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      for (const off of subscriptions.splice(0)) {
        try {
          off()
        } catch {
          // 贡献给的 unsubscribe 自己抛了：已经是释放路径，别让它打断其余清理。
        }
      }
      callbacks.clear()
      viewsByProvider.clear()
      occurrences.delete(disposeResolution)
    }
    occurrences.add(disposeResolution)

    return {
      source: { getSnapshot: source.getSnapshot, subscribe: source.subscribe },
      ready: Promise.all(settle).then(() => undefined),
      select: (id: string) => {
        const selected = callbacks.get(id)
        if (
          lifetime.signal.aborted ||
          selected === undefined ||
          selected.provider.lifetime.signal.aborted ||
          selected.action.disabled ||
          selected.action.children !== undefined
        ) {
          return
        }
        const run = selected.action.run
        const failureLabel = selected.action.failureLabel ?? '菜单项执行失败'
        disposeResolution()
        if (run === undefined) return
        try {
          void Promise.resolve(run()).catch((error: unknown) => {
            log('菜单项执行失败', error)
            notify(failureLabel)
          })
        } catch (error) {
          log('菜单项执行失败', error)
          notify(failureLabel)
        }
      },
      dispose: disposeResolution
    }
  }

  const close: DshContextMenusService['close'] = () => {
    if (shared !== null) {
      shared.dismiss()
      shared = null
    }
    activeStore.set(null)
    openerStore.set(null)
  }

  return {
    active: { getSnapshot: activeStore.getSnapshot, subscribe: activeStore.subscribe },
    opener: { getSnapshot: openerStore.getSnapshot, subscribe: openerStore.subscribe },
    registeredKinds: { getSnapshot: kindsStore.getSnapshot, subscribe: kindsStore.subscribe },

    register(contribution: DshMenuContribution): () => void {
      requireOpenable()
      if (typeof contribution?.id !== 'string' || typeof contribution?.target !== 'string') {
        throw new Error('contextMenus.register: 贡献需要 id 与 target（目标类别）')
      }
      const key = `${encodeURIComponent(contribution.target)}/${encodeURIComponent(contribution.id)}`
      if (providers.has(key)) throw new Error(`Duplicate menu contribution: ${key}`)
      const provider: Provider = {
        id: contribution.id,
        target: contribution.target,
        order: typeof contribution.order === 'number' ? contribution.order : 0,
        lifetime: new AbortController(),
        observe: contribution.observe,
        resolve: contribution.resolve
      }
      providers.set(key, provider)
      publishKinds()
      return () => {
        if (provider.lifetime.signal.aborted) return
        if (providers.get(key) === provider) providers.delete(key)
        provider.lifetime.abort()
        publishKinds()
      }
    },

    resolve,

    open(target, _point, opts) {
      requireOpenable()
      close()
      const resolution = resolve(target)
      shared = {
        resolution,
        dismiss: () => resolution.dispose()
      }
      activeStore.set(target)
      openerStore.set(opts?.opener ?? null)
    },

    close,

    notify
  }
}
