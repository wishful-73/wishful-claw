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
 * - 不改用户自定义键位（没有可存的地方）。插件给的 `defaults` 即生效键位。
 *   → T-483 补上了「可存的地方」：覆盖层（`setOverride`）+ localStorage，见文件下半段。
 */

/** T-483：宿主侧覆盖项。`disabled` 优先于 `binding`。 */
export interface DshShortcutOverride {
  /** 用户在设置页关掉它 —— 整条跳过，插件自己的 `resolve` 都不会被问。 */
  disabled?: boolean
  /** 用户改了键位 —— 顶替插件的 `defaults[platform]`；`null` 表示「这个平台不绑」。 */
  binding?: DshShortcutBinding | null
}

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
  /** T-483：宿主填的归属 —— 插件自己不会写这个字段。 */
  owner?: string
}

export interface DshShortcutsService {
  register(registration: DshShortcutRegistration): () => void
  subscribe(listener: () => void): () => void
  list(): DshShortcutRegistration[]
  /** 宿主内部：把一次按键交给注册表。返回 `true` 表示已被处理（调用方应 `preventDefault`）。 */
  handleKey(event: DshShortcutKeyEvent, answer: { editable: boolean; terminal?: boolean }): boolean
  /** T-483：宿主登记「这条 id 是哪个插件注册的」。 */
  registerOwned(registration: DshShortcutRegistration, owner: string): () => void
  /** T-483：设置页用 —— 关掉 / 改键 / 复位。 */
  setOverride(id: string, override: DshShortcutOverride): void
  getOverride(id: string): DshShortcutOverride | undefined
  getOverrides(): Record<string, DshShortcutOverride>
  clearOverride(id: string): void
  /** T-483：覆盖项变了要通知设置页刷新（与 `subscribe` 分开：那个是给插件的）。 */
  subscribeOverrides(listener: () => void): () => void
  /** T-483：启动时灌入持久化的覆盖项（渲染层从 localStorage 读，本模块不碰存储）。 */
  hydrateOverrides(source: Record<string, DshShortcutOverride>): void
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
  /** T-483：用户覆盖项 —— 只存「跟默认不一样」的，插件卸载后自然失效。 */
  const overrides = new Map<string, DshShortcutOverride>()
  const overrideListeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const notifyOverrides = (): void => {
    for (const listener of [...overrideListeners]) listener()
  }

  const registerInner = (registration: DshShortcutRegistration): (() => void) => {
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
      // T-483：插件走了，它的覆盖项也没有意义了 —— 一起清掉，别留幽灵设置。
      if (overrides.delete(registration.id)) notifyOverrides()
      notify()
    }
  }

  return {
    register(registration) {
      return registerInner(registration)
    },

    registerOwned(registration, owner) {
      const withOwner: DshShortcutRegistration =
        typeof owner === 'string' && owner !== '' ? { ...registration, owner } : registration
      return registerInner(withOwner)
    },

    subscribe(listener) {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },

    subscribeOverrides(listener) {
      overrideListeners.add(listener)
      return (): void => {
        overrideListeners.delete(listener)
      }
    },

    list() {
      return [...entries]
    },

    setOverride(id, override) {
      if (typeof id !== 'string' || id === '') return
      overrides.set(id, { ...override })
      notifyOverrides()
    },

    getOverride(id) {
      const found = overrides.get(id)
      return found === undefined ? undefined : { ...found }
    },

    getOverrides() {
      const out: Record<string, DshShortcutOverride> = {}
      for (const [id, override] of overrides) out[id] = { ...override }
      return out
    },

    clearOverride(id) {
      if (!overrides.delete(id)) return
      notifyOverrides()
    },

    hydrateOverrides(source) {
      if (typeof source !== 'object' || source === null) return
      let changed = false
      for (const [id, value] of Object.entries(source)) {
        if (typeof id !== 'string' || id === '') continue
        if (typeof value !== 'object' || value === null) continue
        const next: DshShortcutOverride = {}
        if (value.disabled === true) next.disabled = true
        const binding = value.binding
        if (binding === null) next.binding = null
        else if (
          typeof binding === 'object' &&
          binding !== null &&
          typeof (binding as DshShortcutBinding).code === 'string' &&
          Array.isArray((binding as DshShortcutBinding).modifiers)
        ) {
          next.binding = {
            code: (binding as DshShortcutBinding).code,
            modifiers: (binding as DshShortcutBinding).modifiers.map((item) => String(item))
          }
        }
        overrides.set(id, next)
        changed = true
      }
      if (changed) notifyOverrides()
    },

    handleKey(event, answer) {
      const platform = currentShortcutPlatform()
      for (const entry of [...entries]) {
        const override = overrides.get(entry.id)
        // T-483：用户关掉的键位连问都不问插件 —— 它没有「被关掉时该干什么」的语义。
        if (override?.disabled === true) continue
        const binding =
          override !== undefined && 'binding' in override ? override.binding : entry.defaults?.[platform]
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

/** T-483：覆盖项的存储键（渲染层 localStorage，宿主自己的偏好，与插件升级无关）。 */
export const SHORTCUT_OVERRIDES_STORAGE_KEY = 'dsh.shortcut.overrides'

export function sharedDshShortcuts(): DshShortcutsService {
  if (shared === null) shared = createDshShortcuts()
  return shared
}

/**
 * T-483：把 localStorage 里的覆盖项灌进注册表。
 *
 * 只读，不写回；坏数据（旧版本 / 手改）整条跳过，不许因此让启动挂掉。
 */
export function hydrateShortcutOverridesFromStorage(): void {
  if (typeof localStorage === 'undefined') return
  try {
    const raw = localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)
    if (raw === null || raw === '') return
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return
    sharedDshShortcuts().hydrateOverrides(parsed as Record<string, DshShortcutOverride>)
  } catch (error) {
    console.warn('[dsh-shortcuts] 覆盖项读不出来，按默认键位走：', error)
  }
}

/** T-483：设置页写完覆盖项调这里落盘。 */
export function persistShortcutOverrides(overrides: Record<string, DshShortcutOverride>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(SHORTCUT_OVERRIDES_STORAGE_KEY, JSON.stringify(overrides))
  } catch (error) {
    console.warn('[dsh-shortcuts] 覆盖项存不下去：', error)
  }
}

/** 仅测试用：清空单例。 */
export function resetDshShortcutsForTests(): void {
  shared = null
  scopedCache.clear()
}

/**
 * T-483：给某个插件看的 `shortcuts` 面 —— 形状与契约完全一致，只多记一个归属。
 *
 * 为什么要有它：插件契约里 `register(spec)` 不带「我是谁」，而设置页必须能说清
 * 「这条是哪个插件塞给我的」。归属只能由宿主在把服务递给插件的那一刻写进去。
 *
 * 同一个 owner + 同一个底层服务复用同一个包装对象 —— 插件可能 `ctx.get('shortcuts')`
 * 两次并比较身份，每次给新对象会让它以为服务换了。
 */
const scopedCache = new Map<DshShortcutsService, Map<string, DshShortcutsService>>()

export function scopedDshShortcuts(base: DshShortcutsService, owner: string): DshShortcutsService {
  let byOwner = scopedCache.get(base)
  if (byOwner === undefined) {
    byOwner = new Map<string, DshShortcutsService>()
    scopedCache.set(base, byOwner)
  }
  const hit = byOwner.get(owner)
  if (hit !== undefined) return hit
  const face: DshShortcutsService = {
    register: (registration) => base.registerOwned(registration, owner),
    registerOwned: (registration, innerOwner) => base.registerOwned(registration, innerOwner),
    subscribe: (listener) => base.subscribe(listener),
    subscribeOverrides: (listener) => base.subscribeOverrides(listener),
    list: () => base.list(),
    handleKey: (event, answer) => base.handleKey(event, answer),
    setOverride: (id, override) => base.setOverride(id, override),
    getOverride: (id) => base.getOverride(id),
    getOverrides: () => base.getOverrides(),
    clearOverride: (id) => base.clearOverride(id),
    hydrateOverrides: (source) => base.hydrateOverrides(source)
  }
  byOwner.set(owner, face)
  return face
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
  // T-483：监听挂上之前先吃一遍用户覆盖项 —— 否则重启后「已关掉的键」会先响一次。
  hydrateShortcutOverridesFromStorage()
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
