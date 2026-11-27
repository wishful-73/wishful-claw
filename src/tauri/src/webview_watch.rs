//! WebView2 进程失败观测（T-247）
//!
//! ## 为什么需要它
//!
//! 2026-11-11 09:32 那次「主窗体黑屏、只剩内置浏览器还亮」，现场是从 Crashpad
//! 事后翻出来的：`msedge.dll` 的 **browser 进程** `0xc0000005`。browser 进程一死，
//! 挂在它下面的 renderer / GPU 全没了 —— 这就是黑屏的机制，跟渲染层代码无关。
//!
//! 但整个过程应用自己**一句话都没记**。用户只看到「用着用着强退」，排查只能靠
//! 事后捞 dump。所以这里挂上 `ICoreWebView2::add_ProcessFailed`，崩的瞬间把
//! kind / 退出码 / 进程描述写进 `logs/YYYY-MM-DD.log`，崩溃才开始可统计。
//!
//! ## 七种 kind，处置不一样
//!
//! | kind | 值 | 含义 | 处置 |
//! |---|---:|---|---|
//! | `UNKNOWN_PROCESS_EXITED` | 0 | 未知 | 只记 |
//! | `RENDER_PROCESS_EXITED` | 1 | 某个 renderer 没了 | 只记（**不自动 reload**，见下） |
//! | `RENDER_PROCESS_UNRESPONSIVE` | 2 | renderer 卡死 | 只记 |
//! | `FRAME_RENDER_PROCESS_EXITED` | 3 | 某个 iframe 的 renderer 没了 | 只记 |
//! | `UTILITY_PROCESS_EXITED` | 4 | 工具进程 | 只记 |
//! | `SANDBOX_HELPER_PROCESS_EXITED` | 5 | 沙箱助手 | 只记 |
//! | `GPU_PROCESS_EXITED` | 6 | GPU 进程 | 只记 |
//! | `BROWSER_PROCESS_EXITED` | 7 | **browser 进程没了** | 只记 + **标致命** |
//!
//! ## 为什么 renderer 挂了不自动 `Reload()`
//!
//! 第一直觉是「renderer 挂了就 reload，白屏自动恢复」。但这会把用户的输入丢掉 ——
//! 输入框里没发出去的长文本、正在编辑的草稿，reload 一次全没。而 renderer 崩溃
//! 本身在 WebView2 里会自动重建（它自己会重新加载当前文档），壳插手反而更糟。
//!
//! 所以这里**只做观测，不做自愈**。真要做自愈，得先有「把未发送的草稿存到 session
//! storage」这条前提，否则就是拿用户的数据换一个好看的白屏恢复。
//!
//! ## 这条线能回答什么问题
//!
//! 之前所有关于崩溃的讨论都卡在「崩在哪一步」。有了这行日志，至少要能回答：
//!
//! 1. 崩的是 browser / renderer / GPU 哪一层；
//! 2. 退出码是什么（`0xc0000005` 访问违例 / `0x80000003` 断点 / 正常退出）；
//! 3. 崩之前活了多久（配合启动日志的时间戳）。
//!
//! 有了这三样，「是不是 WebView2 运行时自己的 bug」才可能被判断，而不是靠猜。

/// 给一个 webview 装上 WebView2 进程失败监听。
///
/// 失败不致命：装不上只记一行日志。监听本身是为了排查，不能因为它让应用起不来。
///
/// 主窗口和内置浏览器面板都要装：主窗口崩了是黑屏，面板崩了是白板，两种都是
/// 「用户只看到没好、日志一句没有」。
pub fn install<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    #[cfg(target_os = "windows")]
    install_windows(webview);

    #[cfg(not(target_os = "windows"))]
    {
        let _ = webview;
    }
}

#[cfg(target_os = "windows")]
fn install_windows<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND,
    };
    use webview2_com::ProcessFailedEventHandler;
    use windows::core::Interface;

    let result = webview.with_webview(|platform| unsafe {
        let controller = platform.controller();
        let core = match controller.CoreWebView2() {
            Ok(core) => core,
            Err(e) => {
                crate::log::log_from("crash", &format!("ProcessFailed 监听装不上（CoreWebView2）: {e}"));
                return;
            }
        };

        let handler = ProcessFailedEventHandler::create(Box::new(
            |_sender, args: Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2ProcessFailedEventArgs>| {
                let Some(args) = args else { return Ok(()) };

                // COM 这三个都是出参式（`*mut` 而不是返回值），见
                // `webview2-com-sys-0.39.1/src/bindings.rs:30853` / `:30940`。
                let mut raw_kind = COREWEBVIEW2_PROCESS_FAILED_KIND(0);
                let kind = match args.ProcessFailedKind(&mut raw_kind) {
                    Ok(()) => raw_kind.0,
                    Err(_) => -1,
                };
                let (name, fatal) = kind_label(kind);

                // 退出码只在 `_2` 代接口上，1 代只有 kind。
                let exit_code = args
                    .cast::<ICoreWebView2ProcessFailedEventArgs2>()
                    .ok()
                    .and_then(|a2| {
                        let mut code = 0i32;
                        a2.ExitCode(&mut code).ok().map(|_| code)
                    });

                let mut line = format!("[webview2] 进程失败 kind={name}({kind})");
                if let Some(code) = exit_code {
                    line.push_str(&format!(" exitCode=0x{:08X}", code as u32));
                }
                if fatal {
                    line.push_str(" —— browser 进程没了，整个 WebView 报废，窗口会黑屏");
                }
                crate::log::log_from("crash", &line);

                Ok(())
            },
        ));

        let mut token = 0i64;
        if let Err(e) = core.add_ProcessFailed(&handler, &mut token) {
            crate::log::log_from("crash", &format!("ProcessFailed 注册失败: {e}"));
        }
    });

    if let Err(e) = result {
        crate::log::log_from("crash", &format!("with_webview 失败，崩溃监听没装上: {e}"));
    }
}

/// kind 数值 → (名字, 是否致命)。
///
/// 用数值而不是和常量比对：常量是 `COREWEBVIEW2_PROCESS_FAILED_KIND` 的 newtype，
/// 跨 `windows` crate 版本比对要靠 `PartialEq` 实现，取 `.0` 更稳。数值口径来自
/// `webview2-com-sys-0.39.1/src/bindings.rs:700-714`。
#[cfg(target_os = "windows")]
fn kind_label(kind: i32) -> (&'static str, bool) {
    match kind {
        0 => ("UNKNOWN_PROCESS_EXITED", false),
        1 => ("RENDER_PROCESS_EXITED", false),
        2 => ("RENDER_PROCESS_UNRESPONSIVE", false),
        3 => ("FRAME_RENDER_PROCESS_EXITED", false),
        4 => ("UTILITY_PROCESS_EXITED", false),
        5 => ("SANDBOX_HELPER_PROCESS_EXITED", false),
        6 => ("GPU_PROCESS_EXITED", false),
        7 => ("BROWSER_PROCESS_EXITED", true),
        _ => ("UNRECOGNIZED", false),
    }
}
