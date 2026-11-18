/**
 * T-386：座位出口 —— 布局里写 `<SlotOutlet name="sidebar" />`，谁来渲染由注册表说了算。
 *
 * 空座渲染 `null`（不是空 div）：判据 2 要求「撤掉后不留占位、布局无位移」，
 * 留一个空 wrapper 就已经位移了。
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  resolveList,
  resolveSingle,
  slotRegistry,
  slotSpec,
  type SlotEntry,
  type SlotName,
  type SlotRegistry
} from './registry'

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

  if (spec.kind === 'single') {
    const winner = resolveSingle(entries)
    if (!winner) return null
    const Winner = winner.component
    return <Winner {...props} />
  }

  const list = resolveList(entries)
  if (list.length === 0) return null
  return (
    <>
      {list.map((entry) => {
        const Item = entry.component
        return <Item key={entry.id} {...props} />
      })}
    </>
  )
}
