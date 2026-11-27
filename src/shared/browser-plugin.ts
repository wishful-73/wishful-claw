/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

export const BUILTIN_BROWSER_PARTITION = 'persist:wishfulclaw-browser'
export const BROWSER_SETTINGS_STORAGE_KEY = 'wishfulclaw-settings'
export const BROWSER_USER_DATA_REUSE_SETTING_KEY = 'browserUserDataReuseEnabled'
export const BROWSER_USER_DATA_SOURCE_SETTING_KEY = 'browserUserDataSource'

export const BROWSER_USER_DATA_SOURCES = ['auto', 'chrome', 'edge', 'brave', 'chromium'] as const
export type BrowserUserDataSource = (typeof BROWSER_USER_DATA_SOURCES)[number]
export type ConcreteBrowserUserDataSource = Exclude<BrowserUserDataSource, 'auto'>
export const DEFAULT_BROWSER_USER_DATA_SOURCE: BrowserUserDataSource = 'auto'

export function isBrowserUserDataReuseEnabled(value: unknown): boolean {
  return value !== false
}

export function normalizeBrowserUserDataSource(value: unknown): BrowserUserDataSource {
  return BROWSER_USER_DATA_SOURCES.includes(value as BrowserUserDataSource)
    ? (value as BrowserUserDataSource)
    : DEFAULT_BROWSER_USER_DATA_SOURCE
}

/**
 * 把 Electron 外壳的 UA 洗成一个普通 Chromium UA。
 *
 * Electron 的默认 UA 形如：
 *   Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) wishful-claw/0.2.29 Chrome/142.0.0.0 Electron/43.2.0 Safari/537.36
 * 其中 `<应用名>/<版本>` 与 `Electron/<版本>` 两个 token 会暴露外壳身份，站点据此判定「非标准客户端」并拒绝登录。
 *
 * 只删这两个 token 不保险：应用名会随打包改名，也可能残留其它自定义 token。
 * 因此改为按「平台 + 真实 Chrome 版本」重建 —— 对外只有一个标准 Chromium 的身份，且版本号是真的。
 *
 * ## 只在**真的**带 Electron 标识时重建（T-265 / BUG-A）
 *
 * 原来这段无条件重建，于是 WebView2 原生 UA 里的 `Edg/145.0.0.0` 被一起丢掉：
 * 用户在「关闭设备模拟」时本该回到原生 Edge 身份，结果拿到的是一层
 * 「Chrome + Edge 的 client hints」的缝合身份 —— `navigator.userAgent` 说
 * Chrome，`userAgentData.brands` 还说 Microsoft Edge，站点一眼判定伪装。
 *
 * 所以判据改成**有没有 Electron token**：没有就原样返回。
 * 非 Electron 宿主（WebView2 / 真浏览器）的 UA 本来就是它真实身份，
 * 我们没有理由、也没有资格替它改。
 */
export function stripElectronFromUserAgent(userAgent: string): string {
  // 不带 Electron 标识 ⇒ 这就是宿主真实身份，一个字符都别动
  if (!/Electron\/|wishful-claw\/|wishful-claw\//i.test(userAgent)) {
    return userAgent
  }

  const platform = /\(([^)]*)\)/.exec(userAgent)?.[1]
  const chromeVersion = /Chrome\/([\d.]+)/.exec(userAgent)?.[1]
  if (platform && chromeVersion) {
    return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`
  }
  // 兜底：非 Chromium 内核（正常不该走到）。至少别原样把 Electron token 带出去。
  return userAgent
    .replace(/\sElectron\/[^\s]+/g, '')
    .replace(/\swishful-(?:claw|work)\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * 免费对话页专用：把宿主 UA 洗成一个**普通桌面 Chrome**。
 *
 * 与上面 `stripElectronFromUserAgent` 的分工必须分清，两者判据相反：
 *
 * - `stripElectronFromUserAgent`：只在**真的带 Electron 标识**时改写，其余原样返回。
 *   它服务的是内置浏览器面板 —— 那里关闭设备模拟时，用户要回到宿主真实身份。
 * - 本函数：**无条件**去掉 Edge / Electron 痕迹，对外只留 Chrome。
 *   它服务的是免费对话页 —— 那几个站点（DeepSeek 等）会对 `Edg/` 直接弹
 *   「使用环境异常」拦截登录（T-311，2026-11-12 实测弹窗）。
 *
 * 所以这两个函数不能合并，也不能互相调用。
 *
 * ## 为什么只删 token，不重建整个 UA
 *
 * 重建会连带改掉 `navigator.userAgentData.brands`，两边对不上就被判伪装
 * （T-265 踩过这个坑）。这里只做减法：削掉 `Edg/<版本>`、
 * `Electron/<版本>`、`<应用名>/<版本>` 三类 token，平台段、Chrome 版本、
 * AppleWebKit / Safari 段全部保留原样。
 */
export function toPlainChromeUserAgent(userAgent: string): string {
  return (
    userAgent
      // Edge token，形如 ` Edg/145.0.0.0`
      .replace(/\sEdg\/[\d.]+/g, '')
      // WebView2 token，形如 ` Microsoft Edge WebView2/145.0.0.0`
      //
      // T-311 复测漏网的那一段：第一版只删了 `Edg/`，这条留着。
      // WebView2 的完整 UA 是
      //   … Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0 Microsoft Edge WebView2/145.0.0.0
      // 删掉 `Edg/` 之后尾巴还剩 `Microsoft Edge WebView2/...`，站点照样一眼认出宿主。
      .replace(/\sMicrosoft\s+Edge\s+WebView2\/[\d.]+/gi, '')
      // Electron token
      .replace(/\sElectron\/[^\s]+/g, '')
      // 应用名 token：`wishful-claw/0.2.29` / `wishful-claw/2.0.0`
      .replace(/\swishful-(?:claw|work)\/[\d.]+/gi, '')
      // 其它 `Xxx/1.2.3` 形态的自定义 token 不碰 —— 宁可漏删，不可误删 Chrome/Safari 段
      .replace(/\s{2,}/g, ' ')
      .trim()
  )
}
