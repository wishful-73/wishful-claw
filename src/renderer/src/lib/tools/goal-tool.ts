/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

/*
 * T-306（2026-11-12）：get_goal / create_goal / update_goal 的真实现在
 * C# Native Worker，渲染层只剩零读者的 `definition` 与空壳 `execute`，
 * 已按 T-306 裁定删除。
 */

/** 3 个 goal 工具的注册点，现在没有渲染层工具需要注册。 */
export function registerGoalTools(): void {
  // intentionally empty — implementations live in the C# Native Worker
}
