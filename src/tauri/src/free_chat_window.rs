//! 免费对话独立窗口（T-402）。
//!
//! ## 为什么另开一扇窗，而不是在内容区里显示
//!
//! 免费对话原来是一「页」：`ui-store.openFreeChatPage()` 把 `freeChatPageOpen` 置真、
//! 顺手把左栏也收起来，然后 `content-area.tsx:47` 直接 `return <FreeChatPage />` ——
//! 聊天页整棵从 DOM 里消失。用户的原话是「开着免费对话就看不到操作，操作就看不到免费对话」，
//! 那不是排版挤，是真的没有那个节点。
//!
//! ## 与剪贴板面板的区别（重要）
//!
//! `clipboard_window.rs` 那个是**浮层**：无边框、置顶、不进任务栏、失焦自动隐藏，
//! 并且 `decorations(false)` / `shadow(false)` / `transparent(true)` 三件套必须成对
//! （T-329 的四角白块就是这套参数没对齐）。这里是**普通窗口**：可缩放、进任务栏。
//! 那三件套一个都不抄。
//!
//! T-576 起本窗也是 `decorations(false)`，但**只取这一项**：`shadow` / `transparent`
//! 一个都不加 —— 它们会把「普通窗口」变成浮层。理由：老大要的直接是「顶部不要图标
//! 与标题」，而这两样由系统标题栏画，不关掉 decorations 无论怎么调都去掉不干净。
//! 无边框后的拖动 / 关闭由前端站点 tab 条自己顶（见 `create()` 里那段注释）。
//!
//! ## 单例
//!
//! 窗口 label 写死 `free-chat`，`open()` 先找再建：已有就 `unminimize → show → focus`
//! 三步（只 `show` 在 Windows 上不抢焦点，用户会以为点了没反应），没有才建。
//!
//! ## 子 WebView 的归属
//!
//! 站点是 `<webview>` 子元素 ⇒ 壳侧是 `Window::add_child` 建的原生子 WebView
//! （`pane/create.rs`）。那边原来写死 `get_window("main")`，本单加了可选的
//! `windowLabel` 参数；本窗口的前端在入口处设 `window.__WISHFUL_PANE_HOST_LABEL__`，
//! shim 把它带进 `pane:create`，pane id 也带上同名前缀，避免两扇窗各自从 `wv-1`
//! 数起撞在一起。
//!
//! 窗口销毁时子 WebView 跟着没，但注册表里的句柄还在 —— 不摘掉的话下次开窗
//! 同 id 会走「复用」分支去 `set_position` 一个死句柄。见 `on_window_event` 那段。

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// 窗口 label。前端探针、`open()`、pane id 前缀都按它找，改名要全改。
pub const WINDOW_LABEL: &str = "free-chat";

/// 子 WebView 的 id 前缀。与 shim 的 `__WISHFUL_PANE_HOST_LABEL__` 拼法一致：
/// `<label>-wv-<seq>`。两边写死同一个字面量，改一处就得改另一处。
const PANE_ID_PREFIX: &str = "free-chat-wv-";

/// 初始尺寸。免费对话是网页，1400×940 的主窗那样给满屏没必要，
/// 但比剪贴板面板（420×560）大得多 —— 站点是完整聊天界面。
///
/// 默认尺寸，**与插件市场弹窗同一个数**（`resizable-dialog-content.tsx` 的 `RESIZABLE_DIALOG_DEFAULT_*`，
/// 两边由 `tests/resizable-dialog` 断言钉在一起）。
///
/// T-616（2026-12-08）：1120×820 → 1280×900（老大：「当前免费对话窗口本身就有点偏小了」）；
/// 2026-12-09 08:54 老大定终值：**1100×800**（1280×900 太满，主窗默认才 1440×940）。
/// 参照主窗 1440×940（`boot_window.rs`）—— 比它小一档（附属窗不抢主窗），
/// 但明显大过主窗最小 960×640，否则主窗缩小时两扇窗一样大，层级感消失。
/// `min_inner_size(720, 520)` **不动**：弹窗下限 600×440 参照它（窄窗下弹窗得装得下）。
const WIDTH: f64 = 1100.0;
const HEIGHT: f64 = 800.0;

/// 开窗或聚焦。返回 `Ok(true)` 表示「本来就开着，这次只是置前」。
pub fn open(app: &AppHandle) -> Result<bool, String> {
    // ⚠️ 查「开没开」必须走 `get_window`（窗口表），不能走 `get_webview_window`。
    //
    // 实测（T-402 真机，tauri 2.12.5）：`WebviewWindowBuilder::build()` 报
    // `a webview with label `free-chat` already exists`（查的是 `webviews` 表：
    // `manager/webview.rs:461`），而同一时刻 `app.get_webview_window("free-chat")`
    // 返回 `None` —— 它额外要求 `window.is_webview_window()`（`lib.rs:606`），
    // 那个判定是「本窗口下所有 webview 的 label 都等于窗口 label」，建完之后
    // 不成立（实测 `webview_windows()` 只列出 "main"）。于是复用分支永远不命中，
    // 第二次点按钮必报错，前端 catch 又回退全屏页 —— 正是本单要治的病。
    // 窗口表没这层过滤，且 `Window::show/set_focus/unminimize` 对 WebviewWindow 同样适用。
    if let Some(window) = app.get_window(WINDOW_LABEL) {
        // 三步都要：像 `boot_window::reveal_main_window` 一样，只 `show` 不抢焦点
        // 会得到「窗口在任务栏但不在最前」。
        let _ = window.unminimize();
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        crate::log::log_line("免费对话窗口已存在，置前");
        return Ok(true);
    }
    create(app)?;
    Ok(false)
}

fn create(app: &AppHandle) -> Result<(), String> {
    // WebView2 环境与主窗**参数完全一致**：同一目录 + 同一份 browser args。
    // 只对齐一样就会撞 `HRESULT(0x8007139F)`（剪贴板面板与 pane 都踩过，
    // SSoT 在 `webview_env.rs`）。共用目录的另一个意义：站点登录态不用重登。
    let (webview_data_dir, shim_script) = {
        let state = app
            .try_state::<crate::bridge::AppState>()
            .ok_or_else(|| "AppState 未就绪，无法建免费对话窗口".to_string())?;
        (
            state.data_dir.join("webview"),
            crate::shim::script(&state.project_dir, state.is_dev),
        )
    };

    // ⚠️ `initialization_script` 不能省：缺了它页面里没有 `window.api`，
    // 前端一调 `window.api.invoke` 就整棵树挂掉，日志里什么都没有（剪贴板那边实测过）。
    let mut builder =
        WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("free-chat.html".into()))
            .title("免费对话")
            .inner_size(WIDTH, HEIGHT)
            .min_inner_size(720.0, 520.0)
            .data_directory(webview_data_dir)
            .initialization_script(&shim_script)
            // T-576：**不要系统标题栏**。
            //
            // 老大 2026-12-03 17:59：「顶部的图标和免费对话这个标题不要」。
            // 那两样都是 DWM 画在同一条标题栏上的，只改标题文字 / 换图标都去不干净 ——
            // 唯一干净的做法是不要这条标题栏，与主窗（`boot_window.rs`）同款。
            //
            // 代价与配套：窗口从此没有拖动带与关闭按钮，由前端的站点 tab 条自己顶上
            // （`.titlebar-drag` 在 `api-shim.js` 里被接管成拖动 + 双击最大化），
            // 窗口控制通道已改成「作用于调用者窗口」（`bridge/local_channel.rs`），
            // 所以自绘按钮点的是这扇窗而不是主窗。
            //
            // 边缘缩放不用自己写：tao 对未最大化的 undecorated 窗口仍返回 hittest
            // （`tao-0.37.2/src/platform_impl/windows/event_loop.rs` 的 `WM_NCHITTEST` 分支）。
            .decorations(false)
            // 先不显示，等 `show` 再亮 —— 否则会看到一次白屏闪（主窗、剪贴板同款）。
            .visible(false)
            .center();

    if let Some(args) = crate::webview_env::additional_browser_args() {
        builder = builder.additional_browser_args(&args);
    }

    let window = builder.build().map_err(|e| e.to_string())?;

    paint_caption_white(&window);

    let app_for_close = app.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::Destroyed) {
            return;
        }
        let Some(state) = app_for_close.try_state::<crate::bridge::AppState>() else {
            return;
        };
        let removed = state.panes.remove_by_prefix(PANE_ID_PREFIX);
        if removed > 0 {
            crate::log::log_from(
                "free-chat",
                &format!("窗口已关闭，从注册表摘掉 {removed} 个残留子 WebView"),
            );
        }
    });

    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    crate::log::log_line("免费对话窗口已创建");
    Ok(())
}

/// 把系统标题栏钉成纯白（T-404）。
///
/// Windows 11 默认把「个性化 → 颜色」的强调色刷进每个顶层窗口的标题栏。我们
/// 其它界面（主窗、剪贴板、快速搜索）的标题栏都是前端自绘的纯白，唯独这扇窗
/// 用的是**系统边框**，于是它成了全场唯一一条暖色横杠 —— 用户的说法是
/// 「看着有点出戏」。
///
/// 三条属性一起设：底色、标题文字色、1px 边框色。只改底色会留下一圈系统默认
/// 的浅灰边（与 `overlay_window.rs:23` 同款教训）。
///
/// **返回值一律忽略**：`DWMWA_CAPTION_COLOR` 是 Windows 11 才认的属性，Win10
/// 上 `DwmSetWindowAttribute` 返回 `E_INVALIDARG`。硬解会让 Win10 用户直接
/// 打不开这扇窗，比标题栏难看严重得多。理由同 `overlay_window.rs:26-31`。
fn paint_caption_white(window: &tauri::WebviewWindow) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
    };

    // COLORREF 是 0x00BBGGRR，白色与黑色的字节序无所谓。
    const WHITE: u32 = 0x00FF_FFFF;
    const BLACK: u32 = 0x0000_0000;

    let Ok(raw) = window.hwnd() else {
        crate::log::log_from("free-chat", "取窗口句柄失败，跳过标题栏着色");
        return;
    };
    let hwnd = windows::Win32::Foundation::HWND(raw.0);

    for (attr, color) in [
        (DWMWA_CAPTION_COLOR, WHITE),
        (DWMWA_TEXT_COLOR, BLACK),
        (DWMWA_BORDER_COLOR, WHITE),
    ] {
        let _ = unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attr,
                &color as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            )
        };
    }
}
