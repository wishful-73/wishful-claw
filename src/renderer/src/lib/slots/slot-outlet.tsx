/**
 * T-386：座位出口 —— 布局里写 `<SlotOutlet name="sidebar" />`，谁来渲染由注册表说了算。
 *
 * 空座渲染 `null`（不是空 div）：判据 2 要求「撤掉后不留占位、布局无位移」，
 * 留一个空 wrapper 就已经位移了。
 */

import { Fragment, useCallback, useMemo, useSyncExternalStore } from 'react'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  dshProjectionRevision,
  readDshProjection,
  subscribeDshProjections
} from '@renderer/lib/plugins/dsh-projections'
import {
  isSlotName,
  resolveList,
  resolveSingle,
  slotRegistry,
  slotSpec,
  type SlotEntry,
  type SlotName,
  type SlotRegistry
} from './registry'
import { dshSlotToOurSlot, unimplementedSlots } from './dsh-slot-names'

/**
 * 读某座当前的条目。订阅的是版本号而不是数组 —— 数组每次都是新引用，
 * 拿它当快照会让 `useSyncExternalStore` 每次都判定「变了」。
 */
export function useSlotEntries(
  name: SlotName,
  registry: SlotRegistry = slotRegistry
): readonly SlotEntry[] {
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribe(listener),
    [registry]
  )
  const snapshot = useCallback(() => registry.version(), [registry])
  const version = useSyncExternalStore(subscribe, snapshot, snapshot)
  return useMemo(() => registry.entries(name), [registry, name, version])
}

/**
 * 插件条目崩了时的兑底（T-391）。
 *
 * ## 为什么必须挂在这层
 *
 * 座位里的组件来自**外部插件**，它拿到的是我们递过去的一堆门面，里面任何一个
 * 小缺口（某个图标导出是 undefined、某个服务形状不对）都会在插件自己的 render 里炸。
 * 没有这层的话，炸的是整棵 React 树 —— 用户看到的就是一张 Renderer Error 白屏，
 * 聊天、终端、设置全没了。实测：装上一个 dsh 市场插件就能把壳打到白屏。
 *
 * 兑底只占一条细横条：它不遮挡它所在的布局（输入框、设置页），也不假装成功。
 */
function SlotCrashed({
  pluginId,
  slot,
  error
}: {
  pluginId: string
  slot: string
  error: Error | null
}): React.JSX.Element {
  return (
    <div
      className="mx-1 inline-flex max-w-full items-center gap-1 truncate rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs text-destructive"
      title={`${pluginId} 在座位 ${slot} 渲染失败：${error?.message ?? '未知错误'}`}
    >
      插件 {pluginId} 崩了（座位 {slot}）
    </div>
  )
}

/**
 * T-394 刀 B：dsh 座位组件的标准 props `useProjection(key, select?)`。
 *
 * 插件在自己的组件里当 hook 调它，所以这里可以是 hook；写成模块级常量而不是每次
 * 现造函数，是因为插件常把它塞进 useEffect 的依赖数组 —— 每次换个新函数等于每帧重跑 effect。
 */
function useDshProjection(key: string, select?: (value: unknown) => unknown): unknown {
  // 订阅的是版本号：投影快照变了才重渲染，不是每个流式帧都变。
  useSyncExternalStore(subscribeDshProjections, dshProjectionRevision, dshProjectionRevision)
  const value = readDshProjection(key)
  return typeof select === 'function' ? select(value) : value
}

/** 座位名的两套写法都认（我们自己的 / dsh 的），认不出返回 null。 */
function resolveAnySlotName(raw: string): SlotName | null {
  if (isSlotName(raw)) return raw
  const mapped = dshSlotToOurSlot(raw)
  return mapped !== null && isSlotName(mapped) ? mapped : null
}

/**
 * dsh 标准 props 里的 `renderSlot(name, props?)`：插件在自己的卡片里嵌**另一个座位**。
 *
 * `dsh-550c-boot` 就是这么崩的（真机取证：`props.renderSlot is not a function`）——
 * 它在设置项里嵌一层子座位，我们没给这个函数，它整块挂掉，界面上只剩一条崩溃横条。
 *
 * 三条硬约束：
 *
 * 1. **认不出名字不许抛**。插件写的是 dsh 座位名，我们没实现的那些（占多数）应当
 *    安静地渲染 `null` 并记进「未实现座位」账本 —— 抛异常等于把插件整块打死，
 *    只为了一个内嵌小卡片。
 * 2. **不许自我递归**。座位名解析结果等于当前正在渲染的座位时直接返回 `null`，
 *    否则 `settings.section` 里 `renderSlot('settings.section')` 会把栈打穿。
 * 3. **引用要稳定**。插件会把它塞进 effect 依赖，每帧现造等于每帧重跑（见上面 `useDshProjection`）。
 *    所以按**座位条目**缓存在 WeakMap 里 —— 条目是注册表里的稳定对象。
 */
const seatPropsCache = new WeakMap<SlotEntry, Record<string, unknown>>()

function seatStandardProps(entry: SlotEntry, currentName: SlotName): Record<string, unknown> {
  const cached = seatPropsCache.get(entry)
  if (cached !== undefined) return cached

  const props: Record<string, unknown> = {
    useProjection: useDshProjection,
    renderSlot: (rawName: string, slotProps?: Record<string, unknown>): React.JSX.Element | null => {
      const name = typeof rawName === 'string' ? resolveAnySlotName(rawName) : null
      if (name === null) {
        unimplementedSlots.note(String(rawName), entry.pluginId)
        return null
      }
      if (name === currentName) return null
      return <SlotOutlet name={name} props={slotProps} />
    }
  }
  seatPropsCache.set(entry, props)
  return props
}


/** 座位组件的标准 props（dsh `standardProps` 里我们已实现的那几项）。 */

export function SlotOutlet({
  name,
  props,
  registry
}: {
  name: SlotName
  props?: Record<string, unknown>
  registry?: SlotRegistry
}): React.JSX.Element | null {
  const entries = useSlotEntries(name, registry)
  const spec = slotSpec(name)

  /**
   * 渲染一条座位条目。
   *
   * 内置项（`builtin`）不包边界：它们崩了就是我们的 bug，应该冒到上面那层
   * 显眼的错误页去修；插件项包着，隔离在它自己那一块。
   */
  const renderEntry = (entry: SlotEntry, key: string): React.JSX.Element => {
    const Item = entry.component
    // 顺序：宿主 props（座位上下文）→ 插件自己的 `inject()` / `t`。
    // 后者放后面，是因为它们才是插件组件签名里点名要的；同名冲突时插件自己的优先。
    const element = (
      <Item {...seatStandardProps(entry, name)} {...(props ?? {})} {...(entry.composeProps?.() ?? {})} />
    )
    if (entry.pluginId === 'builtin') return <Fragment key={key}>{element}</Fragment>
    return (
      <ErrorBoundary
        key={key}
        // 座位版本或条目变了就复位 —— 插件重装/重新启用后应该给它一次干净的机会。
        resetKey={`${entry.pluginId}:${entry.id}:${entries.length}`}
        fallback={(error) => <SlotCrashed pluginId={entry.pluginId} slot={name} error={error} />}
      >
        {element}
      </ErrorBoundary>
    )
  }

  if (spec.kind === 'single') {
    const winner = resolveSingle(entries)
    if (!winner) return null
    return renderEntry(winner, `${winner.pluginId}:${winner.id}`)
  }

  const list = resolveList(entries)
  if (list.length === 0) return null
  return <>{list.map((entry) => renderEntry(entry, `${entry.pluginId}:${entry.id}`))}</>
}
