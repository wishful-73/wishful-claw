/*
 * T-306（2026-11-12）：换壳到 .NET Native Worker 之后，这 5 个 memory 工具的
 * 真实现全在 C# 侧，渲染层只剩一堆零读者的 `definition` 和返回
 * "migrated to .NET Native Worker." 的空壳 `execute`。
 *
 * 那些空壳会骗人 —— `ToolHandler` 长得就像「加工具的地方」，
 * 后来者往里加东西会发现不生效。已按 T-306 裁定全删。
 *
 * 文件保留、导出保留，是因为 `lib/tools/index.ts:40` 仍在调用；
 * 删掉调用点等于改 `registerAllTools` 的行为边界，那属于重构，不在本单。
 */

/** 5 个 memory 工具的注册点，现在没有渲染层工具需要注册。 */
export function registerMemoryTools(): void {
  // intentionally empty — implementations live in the C# Native Worker
}
