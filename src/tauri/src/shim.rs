//! `window.api` 注入脚本的唯一构造点。
//!
//! 主窗口和剪贴板面板都要注入同一份 shim —— 两边各写一遍 `include_str!` 的话，
//! 替换占位符的写法迟早漂移（漏一个，页面直接白屏，而且报错只说
//! `Cannot read properties of undefined (reading 'invoke')`，指不到根因）。
//!
//! 2026-11-09 实测踩到：剪贴板面板建出来了，但**没注入 shim**，
//! `clipboard/main.tsx:87` 一调 `window.api.invoke` 就抛 `TypeError`，
//! React 整棵树挂掉 ⇒ 窗口是一片空白，日志里只有「显示面板成功」。
//!
//! 任何要跑本仓前端的窗口都必须 `.initialization_script(&shim::script(...))`。

/// 生成注入脚本：把项目目录名与 dev 标记填进 `shim/api-shim.js` 的占位符。
///
/// - `project_dir`：项目级数据目录名（`.wishful-work` / `.wishful-work-dev`），
///   渲染层用它区分「这个壳在哪个项目上跑」
/// - `is_dev`：debug 构建或显式 `WISHFUL_CLAW_SHELL_DEV=1`
pub fn script(project_dir: &str, is_dev: bool) -> String {
    include_str!("../shim/api-shim.js")
        .replace("__WISHFUL_PROJECT_DIR__", project_dir)
        .replace("__WISHFUL_IS_DEV__", if is_dev { "true" } else { "false" })
}
