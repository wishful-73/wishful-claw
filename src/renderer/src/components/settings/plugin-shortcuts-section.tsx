/**
 * T-483：设置 → 快捷键 里的「插件快捷键」一段。
 *
 * ## 为什么要这一段
 *
 * 插件（现在只有壁纸引擎）按 dsh 契约 `shortcuts.register({ label, aliases, defaults })`
 * 要的是「宿主有个快捷键编辑器，用户能在里面按名字找到它、改掉它、关掉它」。
 * T-478 只给了注册表与分发，于是 `Ctrl+Alt+W` 变成一个**用户不知道哪来的、也关不掉**的黑键 ——
 * 老大原话：「这个壁纸是插件带的，快捷键是你自己弄的？」
 *
 * ## 位置与口径
 *
 * 不占 tab：挂在快捷键页三组（主窗口 / 剪贴板 / 快搜）下面，只有真的有插件注册过才出现。
 * 那三组是主进程 `globalShortcut`（系统级、独占），插件键位是渲染层 capture 阶段 ——
 * 两套机制，混在一个 tab 里会让人以为「关了这个插件键，系统键也关了」。
 *
 * ## 改键为什么先不做
 *
 * 录制要按 `{ code, modifiers }` 采集（`event.code` + ctrl/meta/alt/shift），现成的
 * `MultiShortcutEditor` 收的是 accelerator 字符串（`Alt+Space`）—— 硬接会在两套键位表示之间
 * 来回翻译，出错时表现为「键位显示对了但按下去不响应」。先把「看得见 + 能关掉」做完，
 * 改键单独一刀（T-483 §四 已写明）。
 */

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Keyboard } from 'lucide-react'
import { Switch } from '@renderer/components/ui/switch'
import {
  currentShortcutPlatform,
  persistShortcutOverrides,
  sharedDshShortcuts,
  type DshShortcutBinding,
  type DshShortcutRegistration
} from '@renderer/lib/plugins/dsh-shortcuts'
import { useExtensionStore } from '@renderer/stores/extension-store'

/** 把 `{ code: 'KeyW', modifiers: ['primary','alt'] }` 说成人话。 */
export function describeBinding(binding: DshShortcutBinding | null | undefined): string {
  if (binding === null || binding === undefined) return ''
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform ?? '')
  const parts: string[] = []
  for (const modifier of binding.modifiers) {
    const key = modifier.toLowerCase()
    if (key === 'primary') parts.push(isMac ? 'Cmd' : 'Ctrl')
    else if (key === 'control') parts.push('Ctrl')
    else if (key === 'meta') parts.push(isMac ? 'Cmd' : 'Win')
    else if (key === 'alt') parts.push(isMac ? 'Option' : 'Alt')
    else if (key === 'shift') parts.push('Shift')
  }
  const code = binding.code
  // `KeyW` → `W`，`Digit1` → `1`，其余（`F5` / `Space` / `BracketLeft`）原样。
  const label = code.startsWith('Key') ? code.slice(3) : code.startsWith('Digit') ? code.slice(5) : code
  parts.push(label)
  return parts.join('+')
}

/** 当前平台生效的键位：用户改过的优先，否则插件 `defaults`。 */
function effectiveBinding(registration: DshShortcutRegistration): DshShortcutBinding | null | undefined {
  const override = sharedDshShortcuts().getOverride(registration.id)
  if (override !== undefined && 'binding' in override) return override.binding
  return registration.defaults?.[currentShortcutPlatform()]
}

function labelOf(registration: DshShortcutRegistration): string {
  const raw = registration.label
  if (typeof raw === 'function') {
    try {
      const value = raw()
      return typeof value === 'string' && value !== '' ? value : registration.id
    } catch {
      return registration.id
    }
  }
  return typeof raw === 'string' && raw !== '' ? raw : registration.id
}

export function PluginShortcutsSection(): React.JSX.Element | null {
  const { t } = useTranslation('settings')
  const extensions = useExtensionStore((state) => state.extensions)
  const [items, setItems] = useState<DshShortcutRegistration[]>(() => sharedDshShortcuts().list())
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const service = sharedDshShortcuts()
    const refresh = (): void => {
      setItems(service.list())
      setVersion((value) => value + 1)
    }
    refresh()
    const offList = service.subscribe(refresh)
    const offOverrides = service.subscribeOverrides(refresh)
    return (): void => {
      offList()
      offOverrides()
    }
  }, [])

  const nameOf = useMemo(() => {
    const map = new Map<string, string>()
    for (const extension of extensions) {
      const name = extension.manifest?.name
      if (typeof name === 'string' && name !== '') map.set(extension.id, name)
    }
    return (owner: string | undefined): string => {
      if (owner === undefined || owner === '') return ''
      return map.get(owner) ?? owner
    }
  }, [extensions])

  // `version` 只用来触发重算（覆盖项变了、条目变了），读 `__` 避免 lint 认为它没用上。
  void version

  if (items.length === 0) return null

  const setDisabled = (id: string, disabled: boolean): void => {
    const service = sharedDshShortcuts()
    if (disabled) service.setOverride(id, { ...(service.getOverride(id) ?? {}), disabled: true })
    else {
      const current = service.getOverride(id)
      if (current === undefined) return
      const next = { ...current }
      delete next.disabled
      if (Object.keys(next).length === 0) service.clearOverride(id)
      else service.setOverride(id, next)
    }
    persistShortcutOverrides(service.getOverrides())
  }

  return (
    <div className="space-y-3 border-t border-border p-6">
      <div className="flex items-center gap-2">
        <Keyboard className="size-3.5 text-muted-foreground" />
        <h3 className="text-sm font-medium text-foreground">
          {t('shortcuts.pluginTitle', { defaultValue: '插件快捷键' })}
        </h3>
      </div>
      <p className="text-xs text-muted-foreground">
        {t('shortcuts.pluginHint', {
          defaultValue: '由插件自己注册的键位。关掉它只是不响应按键，插件其余功能不受影响。'
        })}
      </p>

      <div className="divide-y divide-border rounded-lg border border-border">
        {items.map((item) => {
          const binding = effectiveBinding(item)
          const disabled = sharedDshShortcuts().getOverride(item.id)?.disabled === true
          const owner = nameOf(item.owner)
          const keys = describeBinding(binding)
          return (
            <div key={item.id} className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm text-foreground">{labelOf(item)}</div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  {owner !== '' && (
                    <span>
                      {t('shortcuts.pluginFrom', { defaultValue: '来自 {{name}}', name: owner })}
                    </span>
                  )}
                  <span className="font-mono">
                    {keys === ''
                      ? t('shortcuts.pluginUnbound', { defaultValue: '未绑定' })
                      : keys}
                  </span>
                </div>
              </div>
              <Switch
                checked={!disabled}
                onCheckedChange={(next) => setDisabled(item.id, !next)}
                aria-label={labelOf(item)}
              />
            </div>
          )
        })}
      </div>

      <p className="text-xs text-muted-foreground">
        {t('shortcuts.pluginFooter', {
          defaultValue: '键位由插件声明（这里显示的是它的默认值）。插件停用或卸载后，这一条会自动消失。'
        })}
      </p>
    </div>
  )
}
