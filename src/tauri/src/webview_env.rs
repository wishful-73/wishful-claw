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
//! **不共享目录的窗口不要接这里**：插件视图（`plugin_view.rs`）每个插件一个
//! `data_directory`，为的是「登录态不串」。它们自己建环境，参数怎么给都无所谓
//! —— 目录不同就是两份独立环境，不会撞上面那个错。
//!
//! ## 内置浏览器（`pane.rs`）为什么改成共享，而不是当初设想的独立分区
//!
//! 这里原来写的是「内置浏览器分区各有自己的 data_directory，为的是登录态不串」。
//! 2026-11-11 实测发现两件事，那句话站不住：
//!
//! 1. 它**从来没真的独立过** —— `pane:create` 没设 `data_directory`，Tauri 在
//!    Windows 上兜底到 `app_local_data_dir()` = `%LOCALAPPDATA%\com.wishfulwork.desktop`。
//!    也就是说 dev 和正式版**共用同一个目录**，隔离是假的（T-249）。
//! 2. 那个兜底目录跟主窗口的 `<data_dir>/webview/EBWebView` 不同 ⇒ **多出一整套
//!    WebView2 进程组**，首个 pane 白烧 6 个进程 / 303 MB。
//!
//! Electron 可以用 `partition` 做到「同一个 browser 进程 + 不同存储分区」，
//! WebView2 **没有等价物**：UDF 就是环境边界，独立存储必然= 独立进程组。
//! 所以这是一个真实的二选一，不存在两全：
//!
//! | 方案 | 进程组 | 常驻代价 | 站点存储 |
//! |---|---:|---:|---|
//! | 共享主窗口 UDF（当前选择） | 1 | 0 | 写进应用 UDF |
//! | 独立 `<data_dir>/webview-browser` | 2 | **+300 MB** | 完全隔离 |
//!
//! **选了共享**：用户的核心痛点是内存面积，而应用 UI 是 `http://127.0.0.1:…`
//! （本地 origin），与外部站点在 cookie / localStorage 上天然不冲突。
//! 唯一实质损失是「主窗体 WebView2 崩会连带 pane 一起崩」—— 但那是 T-247 要解决的
//! 问题，不是靠多一套进程组能躲掉的。
//!
//! 要改回隔离只需把 `pane/create.rs` 那一行换成
//! `state.data_dir.join("webview-browser")`，**代价就是那 300 MB 回来**。
//!
//! ## ⚠️ 换 UDF 路径 = 换浏览器 profile = 用户所有站点登录全丢
//!
//! T-249 那次换路径就是血的例子：pane 从 `%LOCALAPPDATA%\com.wishfulwork.desktop`
//! 改到 `<data_dir>/webview`，但旧目录里的 cookie / localStorage 没搬，用户升级后
//! 打开免费对话直接被要求重新登录（**T-361**）。补救见
//! [`crate::legacy_webview_profile`]：目标 profile 还全新时才整份接管，已占用一律不碰。
//!
//! 所以这条路径是**数据契约**，不是实现细节：真要改，必须同刀带上迁移。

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
