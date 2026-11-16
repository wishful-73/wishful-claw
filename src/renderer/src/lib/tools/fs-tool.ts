/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

/*
 * T-306（2026-11-12）：Read / Write / Edit / NotebookEdit / LS 的真实现全在
 * C# Native Worker，渲染层原本挂着 5 个 `definition` + 返回
 * "migrated to .NET Native Worker." 的空壳 `execute`。
 *
 * 那些 handler 零读者，却长得像「加工具的地方」，会骗后来者往里加代码。
 * 已按 T-306 裁定全删。文件与导出保留，只因 `lib/tools/index.ts:31` 仍在调用；
 * 删调用点等于改 `registerAllTools` 的边界，属于重构，不在本单。
 */

/** 5 个文件工具的注册点，现在没有渲染层工具需要注册。 */
export function registerFsTools(): void {
  // intentionally empty — implementations live in the C# Native Worker
}
