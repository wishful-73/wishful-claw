/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

/**
 * Build an `oc-media://` URL that streams a local file straight from disk via
 * the custom protocol registered in src/main/lib/local-media-protocol.ts. Unlike
 * fs:read-file-binary, this has no file-size limit — use it for displaying
 * local images/videos in <img>/<video> tags.
 */

/**
 * T-087：Tauri 壳里必须换成 wry 的 workaround 地址。
 *
 * WebView2 只认 http/https/file 这些标准 scheme。wry 的做法是把自定义协议
 * 伪装成 `http://<scheme>.localhost/...` 再装 `http://<scheme>.*` 的拦截器 ——
 * **过滤器按 http 前缀匹配**，所以页面里直接写 `oc-media://` 的资源请求根本不会
 * 进拦截器，直接失败。实测（2026-11-05，CDP 9334）：两种形式只有换过前缀的那种
 * 能被壳接住；没换的报 `ERR_UNKNOWN_URL_SCHEME`。
 *
 * Electron 侧没有这个约束（它自己的 protocol.handle 支持裸 scheme），所以只有
 * 在 Tauri 环境里才改写 —— 判据是 `__TAURI_INTERNALS__`，与 shim 同一口径。
 */
/**
 * T-206：壳能力判据，与 shim 同一口径（`__TAURI_INTERNALS__`）。
 *
 * 不只媒体地址要用它 —— WebView2 与 Electron 的差异还有别的落点：
 * `<webview>` 的 cookie 读写（`browser:clear-cookies` / `browser:import-cookies`）
 * 在 WebView2 协议上根本没有对应能力，壳侧有意不实现（见 plan.md §三）。
 * 渲染层据此隐藏入口，而不是让用户点了吃一条原始报错。
 */
export function isTauriRuntime(): boolean {
  const globals = globalThis as { __TAURI_INTERNALS__?: unknown }
  return Boolean(globals.__TAURI_INTERNALS__)
}

export function filePathToMediaUrl(filePath: string): string {
  const encoded = encodeURIComponent(filePath)
  // Tauri：`oc-media://local/<path>` → `oc-media://localhost/local/<path>` 的 http 形态。
  // 注意 host 用 `localhost`（wry 的还原规则要求这个），路径仍保留 `/local` 段 ——
  // 壳侧 `media.rs:parse_media_url_path` 两种形态都认，这里只负责让请求进得了拦截器。
  return isTauriRuntime()
    ? `http://oc-media.localhost/local/${encoded}`
    : `oc-media://local/${encoded}`
}

/**
 * T-087：判断一个地址是不是「本协议的本地媒体地址」。
 *
 * 为什么不能各处直接写 `startsWith('oc-media://')`：Tauri 下生成的是
 * `http://oc-media.localhost/local/...`，字面量判据会漏。而漏掉的后果不是报错，
 * 是**静默走错分支** —— `image-attachments.ts` 的「编辑重发回读图片」漏判后，
 * 图片会被当成已就绪直接送去构建请求，最后整块丢图，用户只看到图没了。
 *
 * 所以判据集中在这里一处，两种形态都认；新增形态只改这里。
 */
export function isLocalMediaUrl(value: string): boolean {
  return (
    value.startsWith('oc-media://') || value.startsWith('http://oc-media.localhost/')
  )
}
