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

/// 生成注入脚本：把项目目录名、dev 标记、用户主目录填进 `shim/api-shim.js` 的占位符。
///
/// - `project_dir`：项目级数据目录名（`.wishful-work` / `.wishful-work-dev`），
///   渲染层用它区分「这个壳在哪个项目上跑」
/// - `is_dev`：debug 构建或显式 `WISHFUL_CLAW_SHELL_DEV=1`
///
/// 主目录（T-201）是给 `window.electron.process.env` 用的：
/// `project-archive-helpers.ts:82` 的 `getHomeDir()` 靠 `USERPROFILE` 定位
/// SSH 项目档案的记忆根目录，Electron preload 能把 `process.env` 带进渲染层，
/// WebView2 没有这条路 ⇒ 占位符不填就是恒空串、记忆目录退化到相对路径。
pub fn script(project_dir: &str, is_dev: bool) -> String {
    include_str!("../shim/api-shim.js")
        .replace("__WISHFUL_PROJECT_DIR__", project_dir)
        .replace("__WISHFUL_IS_DEV__", if is_dev { "true" } else { "false" })
        .replace("__WISHFUL_HOME_DIR__", &home_dir_literal())
}

/// 主目录的 **JSON 字面量**（已带引号、已转义）。
///
/// 必须是 JSON 而不是裸字符串：Windows 路径里全是反斜杠，
/// 直接插进 JS 源码会被当成转义序列吃掉（`\U` / `\A` 之类），
/// `C:\Users\me` 变成 `C:Usersme`。`serde_json::to_string` 出的 `"C:\\Users\\me"`
/// 嵌进源码才是合法且保真的字面量。
///
/// 两个变量都没有时返回 `""`，渲染层照旧退化，不会抛。
fn home_dir_literal() -> String {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    serde_json::to_string(&home).unwrap_or_else(|_| "\"\"".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 主目录必须原样出现在两侧引号里、反斜杠成对 —— 这是「路径被转义吃掉」的回归判据。
    #[test]
    fn home_dir_is_a_json_literal() {
        let literal = home_dir_literal();
        assert!(
            literal.starts_with('"') && literal.ends_with('"') && literal.len() >= 2,
            "必须是带引号的 JSON 字符串: {literal}"
        );
        // 解析回来必须和原始值一致（没被吃掉反斜杠）
        let parsed: String = serde_json::from_str(&literal).expect("必须是合法 JSON 字符串");
        let expected = std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .unwrap_or_default();
        assert_eq!(parsed, expected);
    }

    /// 三个占位符都必须被替换干净 —— 漏一个，注入的脚本里就留着一个裸标识符，
    /// WebView 那边直接 `ReferenceError`，整个 `window.api` 都建不出来。
    #[test]
    fn script_leaves_no_placeholders() {
        let script = script(".wishful-work-dev", true);
        assert!(!script.contains("__WISHFUL_PROJECT_DIR__"));
        assert!(!script.contains("__WISHFUL_IS_DEV__"));
        assert!(!script.contains("__WISHFUL_HOME_DIR__"));
        assert!(script.contains(".wishful-work-dev"));
    }
}
