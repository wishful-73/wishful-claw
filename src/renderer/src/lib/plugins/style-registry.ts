/**
 * T-384 — 插件自带样式的注入与回收。
 *
 * 两条改皮肤的路并存，分工写死在这里免得后面混：
 * - **改 token**（T-383）：语义化、支持明暗两档、粒度到「一个设计变量」；
 * - **注 CSS**（本文件）：什么都能改，但只有一档，不知道明暗。
 *
 * 本文件的全部重量在**回收**：插件卸载、加载失败、渲染侧崩溃，三条路都必须把它的
 * `<style>` 撤干净。留着残片的后果不是难看，是「下一个插件怎么调都调不对」。
 *
 * 记账方式是 `pluginId → 元素`：同 id 重复注入是**替换**（不是叠加），
 * 这样插件热重载不会越注越多。
 */

/** 只依赖 style 元素的这几项能力，便于测试注入假对象。 */
export interface PluginStyleElement {
  setAttribute(name: string, value: string): void
  remove(): void
  isConnected: boolean
  textContent: string | null
}

export interface PluginStyleDocument {
  createElement(tagName: 'style'): PluginStyleElement
  head: { appendChild(node: PluginStyleElement): unknown }
}

export interface PluginStyleRegistry {
  /** 注入（或替换）插件的样式表，返回「只撤这一张」的 dispose。 */
  insertStyle(pluginId: string, css: string): () => void
  /** 撤掉该插件**全部**样式表。卸载/崩溃路径用这个，可以无脑调用。 */
  disposeAll(pluginId: string): void
  /** 该插件当前挂着几张（正常应该是 0 或 1）。 */
  count(pluginId: string): number
  /** 当前挂着的全部 pluginId。 */
  list(): string[]
}

export const PLUGIN_STYLE_ATTR = 'data-wc-plugin'

/**
 * T-458：宿主保留的 token —— 插件可以读，但**不该改写**。
 *
 * 弹窗、侧栏、输入框的底色全靠这几个变量。一个插件往 `:root` 里写一句
 * `--background: transparent`（或写出一个打错的值），整机界面就透出桌面，
 * 而错误现场出现在市场页，排查会被引到市场插件身上。
 *
 * 这里只**认出来并告警**，不硬拦：插件确实可能有意改皮肤（T-383 的 token 覆盖是正当路径），
 * 真正拦不拦该由那条路径决定，而不是在一个注入函数里偷偷改人家的 CSS。
 */
const HOST_RESERVED_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'destructive-foreground',
  'border',
  'input',
  'ring',
  'radius'
] as const

/**
 * 纯函数：这段 CSS 里有没有改写宿主保留 token，返回被改写的变量名。
 *
 * 只认 `--name:` 形式的声明；`var(--name)` 引用不算。
 */
export function hostTokenOverrides(css: string): string[] {
  const hits: string[] = []
  for (const token of HOST_RESERVED_TOKENS) {
    // 前置得是分隔符，避免 `--dsw-alias-background` 这类同尾词误判
    const pattern = new RegExp(`(^|[^\\w-])--${token}\\s*:`, 'm')
    if (pattern.test(css)) hits.push(`--${token}`)
  }
  return hits
}

function assertPluginId(pluginId: string): void {
  if (!pluginId || !pluginId.trim()) {
    throw new Error('insertStyle: pluginId 不能为空')
  }
}

export function createPluginStyleRegistry(doc: PluginStyleDocument): PluginStyleRegistry {
  const byPlugin = new Map<string, PluginStyleElement[]>()

  function removeElement(pluginId: string, el: PluginStyleElement): void {
    const list = byPlugin.get(pluginId)
    if (!list) return
    const next = list.filter((item) => item !== el)
    if (next.length === 0) byPlugin.delete(pluginId)
    else byPlugin.set(pluginId, next)
    if (el.isConnected) el.remove()
  }

  function insertStyle(pluginId: string, css: string): () => void {
    assertPluginId(pluginId)

    // 同 id 是替换：先把旧的撤掉，再挂新的
    disposeAll(pluginId)

    const el = doc.createElement('style')
    el.setAttribute(PLUGIN_STYLE_ATTR, pluginId)
    el.textContent = css
    doc.head.appendChild(el)

    // T-458：改了宿主保留 token 的插件，现场留一条线索（只告警，不改写）。
    if (typeof console !== 'undefined') {
      const overrides = hostTokenOverrides(css)
      if (overrides.length > 0) {
        console.warn(
          `[plugin-styles] ${pluginId} 改写了宿主保留 token：${overrides.join(', ')}（界面底色可能被它改掉）`
        )
      }
    }

    const list = byPlugin.get(pluginId) ?? []
    list.push(el)
    byPlugin.set(pluginId, list)

    // 只撤自己那一张：即便此后同 id 又注入过新的，也不会被这个旧句柄误删
    return () => removeElement(pluginId, el)
  }

  function disposeAll(pluginId: string): void {
    const list = byPlugin.get(pluginId)
    if (!list) return
    byPlugin.delete(pluginId)
    for (const el of list) {
      if (el.isConnected) el.remove()
    }
  }

  return {
    insertStyle,
    disposeAll,
    count: (pluginId) => byPlugin.get(pluginId)?.length ?? 0,
    list: () => Array.from(byPlugin.keys())
  }
}

let singleton: PluginStyleRegistry | null = null

/**
 * 渲染进程全局唯一实例。
 *
 * dev 构建下额外挂到 `window.__wcPluginStyles`，否则真机验收时没有入口能验证
 * 「注入生效 / 卸载撤干净」—— 插件运行器要到 T-385 才有。
 */
export function getPluginStyleRegistry(): PluginStyleRegistry {
  if (singleton) return singleton
  if (typeof document === 'undefined') {
    throw new Error('getPluginStyleRegistry: 只能在渲染进程里调用')
  }
  singleton = createPluginStyleRegistry(document as unknown as PluginStyleDocument)
  if (import.meta.env?.DEV) {
    ;(window as unknown as Record<string, unknown>).__wcPluginStyles = singleton
  }
  return singleton
}
