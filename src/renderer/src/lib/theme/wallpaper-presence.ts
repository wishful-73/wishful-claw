/**
 * T-525 刀 1：壁纸在场探测 —— 把「让位」的门从插件私有标记换成 dsh 契约 token。
 *
 * 为什么要这层
 * ------------
 * 宿主有一整套「壁纸在场时把实色面降成半透明」的规则（`main.css` 里 `.bg-background`
 * 76% / `.bg-sidebar` 52% / `.bg-card` 68% / `.pinned-turn-surface` 60%）。它们原来统一挂在
 * `body[data-we-wallpaper]` 上 —— 那是 **dsh-wallpaper-engine** 的私有标记。
 *
 * 2026-11-28 实测（dev + CDP）：老大现用的壁纸来自 `dsh-boot-suite` 的 `dsh-chat-wallpaper`，
 * 它**不写任何 `data-we-*`**，只做两件事：
 *
 *   - `html` 上挂 `dsh-cw-light` / `dsh-cw-dark`；
 *   - 按 dsh 契约把 `--dsw-alias-bg-base` 改成 `transparent`（`client.js:2669/2676`），
 *     再把 `body` 底色清掉。
 *
 * 于是那 5 组规则在现网条件下**命中率为 0**：外壳因为读的是 dsh token 自动让开了，
 * 消息流里的卡片 / 气泡 / 代码块读的是我们自己的 `--background` / `--card` / `--muted`
 * （插件一律不动），就永远是一块块实底。T-524 给吸附卡做的 60% 也因此没生效。
 *
 * 判据为什么是这个 token
 * ----------------------
 * 不再认任何插件的私有标记（下一个壁纸插件又得再写一条），改认 dsh 契约本身：
 * **`--dsw-alias-bg-base` 的 alpha 为 0 ⇒ 背后有东西要看 ⇒ 壁纸在场**。
 * 这是 T-500 验证过的唯一跨插件共识（壁纸引擎与 chat-wallpaper 都按它让位）；
 * 没装插件时 `tokens.css:16` 把它映射成 `var(--background)`（不透明），所以规则不命中、
 * 外观逐字节不变。
 *
 * 怎么探
 * ------
 * 用一个 1×1 的隐藏探针元素把 `var(--dsw-alias-bg-base)` 求值成**真实颜色**再读 alpha ——
 * 自定义属性的 computed value 只是 token 流，直接读字符串判断不出透明度。
 *
 * 什么时候重算
 * ------------
 * 只在真正可能变的地方重算：`html` / `body` 的属性变化（插件切换主题/开关壁纸都会动这两处）、
 * `head` 里新增 `<style>`（插件注入样式的方式）、以及启动时一次。不做轮询、不碰插件。
 */

/** 宿主自有的门：`body[data-wc-wallpaper]` —— 与任何插件标记无关。 */
export const WALLPAPER_ATTR = 'data-wc-wallpaper'

/** dsh 契约里「页面底色」那一档。插件要壁纸透出来就必须把它改成 transparent。 */
const BASE_TOKEN = '--dsw-alias-bg-base'

let probe: HTMLSpanElement | null = null
let installed = false

function parseAlpha(color: string): number {
  const value = color.trim().toLowerCase()
  if (!value || value === 'transparent') return 0
  const slash = value.match(/\/\s*([0-9.]+%?)\s*\)$/)
  if (slash) return toAlpha(slash[1])
  const functional = value.match(/^rgba?\(([^)]+)\)$/)
  if (functional) {
    const parts = functional[1].split(/[,/]/).map((part) => part.trim()).filter(Boolean)
    return parts.length >= 4 ? toAlpha(parts[3]) : 1
  }
  return 1
}

function toAlpha(raw: string): number {
  return raw.endsWith('%') ? Number.parseFloat(raw) / 100 : Number.parseFloat(raw)
}

/**
 * 读出 `--dsw-alias-bg-base` 在当前主题下的实际透明度。
 * 返回 `null` 表示这个 token 压根没定义（不是 dsh 契约环境），此时不接管。
 */
function readBaseTokenAlpha(): number | null {
  if (!document.body) return null
  const declared = getComputedStyle(document.documentElement).getPropertyValue(BASE_TOKEN).trim()
  if (!declared) return null
  if (!probe) {
    probe = document.createElement('span')
    probe.setAttribute('aria-hidden', 'true')
    probe.style.cssText =
      'position:fixed;left:-9999px;top:0;width:1px;height:1px;pointer-events:none;opacity:0'
    document.body.appendChild(probe)
  }
  probe.style.backgroundColor = `var(${BASE_TOKEN})`
  return parseAlpha(getComputedStyle(probe).backgroundColor)
}

/** 重新判定并写/清 `body[data-wc-wallpaper]`。返回当前是否壁纸在场。 */
export function syncWallpaperPresence(): boolean {
  const alpha = readBaseTokenAlpha()
  const on = alpha === 0
  const body = document.body
  if (!body) return false
  if (on) {
    if (body.getAttribute(WALLPAPER_ATTR) !== 'on') body.setAttribute(WALLPAPER_ATTR, 'on')
  } else if (body.hasAttribute(WALLPAPER_ATTR)) {
    body.removeAttribute(WALLPAPER_ATTR)
  }
  return on
}

/** 幂等安装探测（全局只装一次）。 */
export function installWallpaperPresence(): void {
  if (installed || typeof document === 'undefined') return
  installed = true

  syncWallpaperPresence()

  const observer = new MutationObserver(() => syncWallpaperPresence())
  // `html` / `body` 的属性：主题切换、`dsh-cw-*` 类变化、插件写内联 token 都落在这里
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })
  if (document.body) {
    observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] })
  }
  // 插件注入 <style> 的方式（chat-wallpaper 走这条）
  observer.observe(document.head, { childList: true })

  // 主题令牌是我们自己写在 `html` 内联样式上的，换主题时 style 变化已被上面覆盖；
  // 这里只兜一次「首帧还没挂完」的情况。
  requestAnimationFrame(() => syncWallpaperPresence())
}
