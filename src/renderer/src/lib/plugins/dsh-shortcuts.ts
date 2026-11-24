/**
 * T-478：`shortcuts` 服务 —— 插件注册全局键位。
 *
 * ## 契约（照插件原文，不猜）
 *
 * `dsh-plugin-wallpaper-engine` 的 `lib/client.js:4990-5006`：
 *
 * ```js
 * shortcuts.register({
 *   id: 'wallpaper.sidebar.toggle',
 *   label: () => weT('壁纸侧栏（呼出 / 关闭）'),
 *   aliases: ['wallpaper sidebar', …],          // 宿主快捷键编辑器里的搜索词
 *   defaults: { 'desktop:windows': { code: 'KeyW', modifiers: ['primary', 'alt'] }, … },
 *   regions: ['page', 'editable', 'terminal'],
 *   modals: [],
 *   resolve: () => ({ status: 'handled', run: () => … } | { status: 'pass' })
 * })
 * ```
 *
 * ## 三条必须守住的规矩
 *
 * 1. **`resolve` 说 pass 就必须让按键继续走**：插件自己会判「现在没什么可开的」，吞掉按键
 *    等于用户按了 Ctrl+Alt+W 却什么都没发生、连别的快捷键也一起哑掉。
 * 2. **`editable` 区要认 `regions`**：没声明 `editable` 的键不许在输入框里抢键 —— 那是数据丢失级事故。
 * 3. **撤销必须真的松手**：插件停用后键位要还回去，否则留幽灵快捷键（用户按到、界面乱动、查无出处）。
 *
 * ## 不做的事
 *
 * - 不做快捷键**编辑器 UI**（插件注释里说的「出现在宿主编辑器里」是上游形态）；
 *   本仓没有快捷键设置页，`label` / `aliases` 原样存下，等有了再显示。
 * - 不改用户自定义键位（没有可存的地方）。插件给的 `defaults` 即生效键位。
 */

export interface DshShortcutBinding {
  code: string
  modifiers: string[]
}

export interface DshShortcutRegistration {
  id: string
  label?: (() => string) | string
  aliases?: string[]
  /** 平台档 → 默认绑定。键形如 `desktop:windows` / `web`。 */
  defaults?: Record<string, DshShortcutBinding | null>
  /** 生效区：`page` / `editable` / `terminal`。缺省按 `['page']`。 */
  regions?: string[]
  modals?: string[]
  /** 按下时问插件「这一次算不算你的」；`handled` 才 `preventDefault` 并 `run`。 */
  resolve?: () => { status: 'handled'; run?: () => void } | { status: 'pass' } | undefined
}

export interface DshShortcutsService {
  register(registration: DshShortcutRegistration): () => void
  subscribe(listener: () => void): () => void
  list(): DshShortcutRegistration[]
  /** 宿主内部：把一次按键交给注册表。返回 `true` 表示已被处理（调用方应 `preventDefault`）。 */
  handleKey(event: DshShortcutKeyEvent, answer: { editable: boolean; terminal?: boolean }): boolean
}

/** 只取用得到的字段 —— 便于单测造事件。 */
export interface DshShortcutKeyEvent {
  code: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  preventDefault?: () => void
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform)

/** 当前平台档名（与插件 `defaults` 的键对齐）。 */
export function currentShortcutPlatform(): string {
  if (typeof navigator === 'undefined') return 'desktop:windows'
  const platform = navigator.platform ?? ''
  if (/Mac/i.test(platform)) return 'desktop:macos'
  if (/Linux/i.test(platform)) return 'desktop:linux'
  return 'desktop:windows'
}

/** 把绑定里的修饰键与事件逐项比对（`primary` = mac 的 Cmd / 其它平台的 Ctrl）。 */
export function shortcutMatches(binding: DshShortcutBinding, event: DshShortcutKeyEvent): boolean {
  if (binding.code !== event.code) return false
  const wanted = new Set(binding.modifiers.map((item) => item.toLowerCase()))
  const expectPrimary = wanted.has('primary')
  const expectControl = wanted.has('control') || (!isMac && expectPrimary)
  const expectMeta = wanted.has('meta') || (isMac && expectPrimary)
  return (
    event.ctrlKey === expectControl &&
    event.metaKey === expectMeta &&
    event.altKey === wanted.has('alt') &&
    event.shiftKey === wanted.has('shift')
  )
}

/** 注册表本体（纯逻辑，无 DOM）。 */
export function createDshShortcuts(): DshShortcutsService {
  const entries: DshShortcutRegistration[] = []
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  return {
    register(registration) {
      if (typeof registration !== 'object' || registration === null) {
        throw new Error('shortcuts.register(spec) 的 spec 必须是对象')
      }
      if (typeof registration.id !== 'string' || registration.id.length === 0) {
        throw new Error('shortcuts.register 的 spec.id 必须是非空字符串')
      }
      if (entries.some((entry) => entry.id === registration.id)) {
        throw new Error(`快捷键「${registration.id}」已经注册过了`)
      }
      entries.push(registration)
      notify()

      let disposed = false
      return (): void => {
        if (disposed) return
        disposed = true
        const index = entries.findIndex((entry) => entry.id === registration.id)
        if (index < 0) return
        entries.splice(index, 1)
        notify()
      }
    },

    subscribe(listener) {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },

    list() {
      return [...entries]
    },

    handleKey(event, answer) {
      const platform = currentShortcutPlatform()
      for (const entry of [...entries]) {
        const binding = entry.defaults?.[platform]
        if (!binding || typeof binding.code !== 'string') continue
        if (!shortcutMatches(binding, event)) continue
        const regions = entry.regions ?? ['page']
        // 输入框 / 终端里的按键只在插件声明了对应区域时才交给它。
        if (answer.editable && !regions.includes('editable')) continue
        if (answer.terminal === true && !regions.includes('terminal')) continue
        let verdict: ReturnType<NonNullable<DshShortcutRegistration['resolve']>>
        try {
          verdict = entry.resolve?.()
        } catch (error) {
          console.warn(`[dsh-shortcuts] ${entry.id} 的 resolve 抛错：`, error)
          continue
        }
        if (verdict?.status !== 'handled') continue
        try {
          verdict.run?.()
        } catch (error) {
          console.warn(`[dsh-shortcuts] ${entry.id} 的 run 抛错：`, error)
        }
        return true
      }
      return false
    }
  }
}

let shared: DshShortcutsService | null = null

export function sharedDshShortcuts(): DshShortcutsService {
  if (shared === null) shared = createDshShortcuts()
  return shared
}

/** 仅测试用：清空单例。 */
export function resetDshShortcutsForTests(): void {
  shared = null
}

/** 焦点是否落在可编辑区（输入框 / 文本域 / contenteditable）。 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false
  const element = target as HTMLElement
  const tag = element.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return element.isContentEditable === true
}

let installed: (() => void) | null = null

/**
 * 挂上全局按键监听（capture 阶段：插件键位先于页面自己的处理）。
 *
 * 幂等 —— 重复调用返回同一个解绑函数。
 */
export function installDshShortcutListener(): () => void {
  if (installed !== null) return installed
  if (typeof window === 'undefined') return (): void => undefined

  const service = sharedDshShortcuts()
  const onKeyDown = (event: KeyboardEvent): void => {
    const handled = service.handleKey(
      {
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey
      },
      { editable: isEditableTarget(event.target) }
    )
    if (handled) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  window.addEventListener('keydown', onKeyDown, true)
  const off = (): void => {
    window.removeEventListener('keydown', onKeyDown, true)
    installed = null
  }
  installed = off
  return off
}
