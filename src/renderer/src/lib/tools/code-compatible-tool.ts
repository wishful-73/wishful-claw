/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

/*
 * T-306（2026-11-12）：PowerShell / Monitor 的真实现在 C# Native Worker，
 * 渲染层只剩零读者的 `definition` 与返回 "migrated to .NET Native Worker."
 * 的空壳 `execute`，已按 T-306 裁定删除。
 *
 * 原实现里那条 `window.electron.process.platform === 'win32'` 判断一并消失 ——
 * 它只决定「注册哪个空壳」，没有别的含义。
 */

/** Code-agent 兼容别名的注册点，现在没有渲染层工具需要注册。 */
export function registerCodeCompatibleTools(): void {
  // intentionally empty — implementations live in the C# Native Worker
}
