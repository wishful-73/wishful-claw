//! WebView2 环境参数的**唯一**来源。
//!
//! ## 为什么要有这个模块
//!
//! WebView2 的规则：`CreateCoreWebView2EnvironmentWithOptions` 可以在**同一个
//! user data folder** 上被调用多次，第二次会挂到已有的 browser 进程组上 —— 但前提是
//! **所有参数完全一致**（data folder、browser arguments、各项 options）。参数一旦漂移，
//! 直接返回 `HRESULT(0x8007139F)`「组或资源的状态不是执行请求操作的正确状态」，
//! 而且错误信息一个字都不提真正的原因。
//!
//! 2026-11-09 实测踩到：剪贴板面板（T-174）自己建环境，主窗口因为开了 CDP
//! 多了 `--remote-debugging-port`，两份参数不一致 ⇒ 面板窗口建不出来，
//! 日志里只有一句看不懂的 0x8007139F。
//!
//! 所以凡是**想跟主窗口共享同一个 WebView2 目录**的窗口，环境参数必须从这里取，
//! 不许各自拼：
//!
//! - [`additional_browser_args`] —— 主窗口与剪贴板面板都调它，拿到的要么都是
//!   `None`（wry 用默认值，两边一致），要么是同一份带端口的字符串
//! - data directory 统一取 `AppState.data_dir.join("webview")`（隔离逻辑只在
//!   `main.rs` 有一份，别处不要重算）
//!
//! **不共享目录的窗口不要接这里**：插件视图（`plugin_view.rs`）和内置浏览器分区
//! （`pane.rs`）各有自己的 data_directory，为的是「登录态不串」。它们自己建环境，
//! 参数怎么给都无所谓 —— 目录不同就是两份独立环境，不会撞上面那个错。

/// WebView2 的额外启动参数。
///
/// ⚠️ **这是「整体覆盖」，不是「追加」。**
/// `wry 0.57.1/src/webview2/mod.rs:308` 用的是
/// `pl_attrs.additional_browser_args.unwrap_or_else(|| 默认值)` —— 只要这里
/// 返回一个非空字符串，Wry 的默认值就全部作废。所以下面必须先原样抄回它的三段，
/// 否则会静默丢掉「禁用 mini menu / PDF OOUI / SmartScreen」和 autoplay 策略，
/// 表现是「菜单突然冒出来 / 自动播放失效」，且不报任何错。
///
/// 返回空串时 `unwrap_or_else` 仍会走默认分支吗？不会 —— 空串是 `Some("")`。
/// 所以 **不加参数时不要调用 `additional_browser_args`**，由调用方判空。
pub fn additional_browser_args() -> Option<String> {
    let port = std::env::var("WISHFUL_CLAW_CDP_PORT").ok()?;
    let port = port.trim();
    if port.is_empty() {
        return None;
    }
    // 抄回 Wry 默认值（见函数注释），再挂调试端口。
    Some(format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
         --autoplay-policy=no-user-gesture-required \
         --remote-debugging-port={port}"
    ))
}
