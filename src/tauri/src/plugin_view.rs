
//! 插件视图窗口（T-084 / t3-iter-2，2026-11-05）。
//!
//! 渲染层入口：`components/layout/WorkspaceSidebar.tsx:246` —— 点侧边栏里插件声明的
//! `views[]`。本仓壳侧原本**零实现**，落进 `guess_worker_method` 猜成
//! `plugin/open`（worker 没有），表现是点了毫无反应且不报错：`openPluginView`
//! 的 `catch` 只 toast 一句，而 `result` 是 `undefined` 时连 toast 都不会弹。
//!
//! ## 与旧实现的对应关系
//!
//! 旧实现 `src/main/ipc/plugin-view-handlers.ts` + `plugins/plugin-window.ts`。
//! 语义按功能逐条对齐，实现方式必须换 —— Electron 那套在 Tauri 上没有对应物。
//!
//! | 旧实现行为 | 本仓怎么做 | 说明 |
//! | --- | --- | --- |
//! | `partition: 'persist:plugin-<id>'` | 每插件一个 `data_directory` | 同样达到「登录态/缓存不互相串」 |
//! | `loadFile(abs)` | `WebviewUrl::External(file://...)` | 只读本地 html |
//! | 已开着就 `show()+focus()` | 同一份注册表判重 | `reused: true` |
//! | `render-process-gone` 崩溃计数 | **未做** | Tauri 没暴露该回调，见下「明确没做的」 |
//! | `nodeIntegration: true` | **做不到** | 见下「能力差异」 |
//!
//! ## 能力差异（不是没写，是这套壳没有）
//!
//! 1. **插件视图里没有 `window.api`**。主窗口的 `window.api` 是 `main.rs` 用
//!    `initialization_script` 注入的 shim，只装给主窗口。插件视图不注入 —— 注入
//!    等于把整套 IPC 能力交给第三方插件页面，与 T-067 导航守卫的初衷相反。
//! 2. **插件视图里没有 Node**。Electron 侧刻意开了 `nodeIntegration`（旧实现注释
//!    写明是 2026-10-27 定案的权限全开），Tauri 的 WebView2 没有对应开关。依赖
//!    `require('fs')` 的插件视图在这里会直接报错。
//!
//! 这两条决定了：**本仓的插件视图只能跑纯前端页面**。不是本次偷懒，要补得先
//! 造一层受控的插件 API 桥，那是独立需求。

mod definition;
mod paths;
mod registry;
mod window;

// `bridge.rs` 拿 `PluginViews` 建 AppState；`main.rs` 直接 `plugin_view::PluginViews::new()`。
pub use registry::PluginViews;
// 测试入口（`plugin_view/tests.rs` 直接调）—— 生产路径不走这里，
// 挂成 `pub` 只会换来 unused 警告。
#[cfg(test)]
pub use definition::parse_view_definition;

use rmpv::Value as MpValue;
use serde_json::Value as JsonValue;

use crate::bridge::AppState;

use window::{close, list, open, status};

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub async fn handle(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "plugin-view:open" => Some(open(app, state, args).await),
        // T-179：三条零调用方通道补齐。
        //
        // 补的理由不是「渲染层要用」—— 现在确实没有调用方。理由是 `plugin-view:open`
        // 开了窗之后**没有任何办法管它**：关不掉（只能用户点 X）、查不到状态。
        // 等做多窗口生命周期时这三条是绕不过去的。
        "plugin-view:list" => Some(list(app, state)),
        "plugin-view:close" => Some(close(app, state, args)),
        "plugin-view:status" => Some(status(app, state, args)),
        _ => None,
    }
}

#[cfg(test)]
mod t179_tests;
#[cfg(test)]
mod tests;
