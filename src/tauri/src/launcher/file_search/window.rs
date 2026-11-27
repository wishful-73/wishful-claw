//! 文件搜索窗口（T-176 step2）。
//!
//! 对应旧实现 `src/main/quick-launcher/file-search.ts:200-278` 的窗口部分。
//!
//! ## 与启动器浮窗（[`crate::launcher::window`]）是**两种东西**
//!
//! | | 启动器 | 文件搜索 |
//! |---|---|---|
//! | 边框 | 无 | **有**（系统标题栏） |
//! | 尺寸 | 600×400 固定 | 960×640，**可缩放**，且记住上次尺寸 |
//! | 任务栏 | 不进 | **进** |
//! | 置顶 | 是 | **否**（它要看文件，不是抢焦点打字） |
//! | 失焦 | 隐藏 | **不隐藏**（用户要滚列表、连开好几个文件） |
//!
//! 这五条一条都不能照抄启动器 —— 旧实现渲染层的注释写得很直白：
//! 「原窗是搜应用的窄条，塞不下带路径/大小/时间的文件列表」（`file-search/main.tsx:5`）。
//!
//! ## 关闭语义
//!
//! `file-search:close` 与点系统关闭按钮都是**真关**（`close()`），不是隐藏。
//! 与启动器相反，理由：文件搜索结果是一次性的，用户下次打开必然要重搜；
//! 留着一个常驻 WebView2（几十 MB）只为省一次 200 ms 建窗，不划算。

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// 窗口 label。`file-search:close` 与建窗都按它找。
///
/// **同时要改 `capabilities/default.json` 的 `windows` 数组** —— 不在名单里拿不到
/// `core:event:*` 权限，`window.api.on('file-search:init')` 会静默不生效，
/// 表现为「从启动器带过来的关键词丢了」。
pub const WINDOW_LABEL: &str = "file-search";

/// 默认尺寸（旧实现 `file-search.ts:203` 同值）。
const DEFAULT_WIDTH: f64 = 960.0;
const DEFAULT_HEIGHT: f64 = 640.0;

/// 最小尺寸：再小左栏分类 + 结果列表就挤成一条。
const MIN_WIDTH: f64 = 720.0;
const MIN_HEIGHT: f64 = 420.0;

/// 打开（或聚焦已有的）文件搜索窗。
///
/// `keyword` 非空时先塞进 [`crate::launcher::Store`] 的待消费槽，
/// 再由渲染层的 `file-search:take-initial-keyword` 取走 —— **不能只靠推送**：
/// 首次开窗时渲染层的 `useEffect` 还没挂上监听，推事件必丢（`main.tsx:326`）。
pub fn open(app: &AppHandle, keyword: &str) -> Result<(), String> {
    let store = app
        .try_state::<crate::bridge::AppState>()
        .ok_or_else(|| "AppState 未就绪，无法打开文件搜索窗".to_string())?;

    if !keyword.trim().is_empty() {
        store.launcher.set_initial_keyword(keyword);
    }

    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        // 已开着：不重建（重建会丢掉用户正在看的结果），只提到前面 + 推新关键词。
        window.show().map_err(|e| e.to_string())?;
        window.unminimize().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        // 这条推送发给「已经挂好监听」的页面，能到；首次开窗那条走槽位，见上。
        if !keyword.trim().is_empty() {
            let _ = window.emit(
                "file-search:init",
                serde_json::json!({ "keyword": keyword.trim() }),
            );
        }
        return Ok(());
    }

    create(app).map(|_| ())
}

/// 建窗并显示。
fn create(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    let state = app
        .try_state::<crate::bridge::AppState>()
        .ok_or_else(|| "AppState 未就绪，无法建文件搜索窗".to_string())?;

    // WebView2 环境：与主窗口 / 启动器**必须是同一份**。理由同 `launcher/window.rs:106`：
    // 不给 `data_directory` 会另起一整套浏览器进程组并写进真实目录（隔离失效）；
    // 给了目录却漏 `additional_browser_args`，在开了 CDP 的会话里会撞 `0x8007139F`。
    let webview_data_dir = state.data_dir.join("webview");
    let shim_script = crate::shim::script(&state.project_dir, state.is_dev);

    // 尺寸沿用上次（`launcher-config.json` 里的两个槽位，T-182）。
    let config = state.launcher.config();
    let width = if config.file_search_width >= MIN_WIDTH {
        config.file_search_width
    } else {
        DEFAULT_WIDTH
    };
    let height = if config.file_search_height >= MIN_HEIGHT {
        config.file_search_height
    } else {
        DEFAULT_HEIGHT
    };

    let mut builder =
        WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("file-search.html".into()))
            .title("文件搜索")
            .inner_size(width, height)
            // 可缩放、记住尺寸 —— 用户会把窗拉大看长路径（T-182）。
            .resizable(true)
            .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
            .maximizable(true)
            .minimizable(true)
            // **进任务栏**：这是常驻工作窗，不是浮层。
            .skip_taskbar(false)
            // **不置顶**：用户切到别的应用看文件时它不该盖在上面。
            .always_on_top(false)
            // 系统标题栏（渲染层注释：「置顶 / 关闭交给系统标题栏，不再自绘」）。
            .decorations(true)
            .transparent(false)
            .data_directory(webview_data_dir)
            .initialization_script(&shim_script)
            .visible(false);

    if let Some(args) = crate::webview_env::additional_browser_args() {
        builder = builder.additional_browser_args(&args);
    }

    let window = builder.build().map_err(|e| e.to_string())?;
    install_resize_memory(&window);
    // 关窗即真关（见模块头），但尺寸要在关之前存下来 —— 用 `CloseRequested` 才有机会。
    install_close_requested(&window, app.clone());

    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(window)
}

/// 记住用户拖出来的尺寸。
///
/// 用 `WindowEvent::Resized` 而不是轮询：拖动时事件很密，但写配置只是内存赋值 +
/// 序列化一个 20 行 JSON，且在事件回调里同步做也才几十微秒。
/// **不做防抖**：真正写盘在窗口关闭时（[`install_close_requested`]），这里只更新内存。
fn install_resize_memory(window: &tauri::WebviewWindow) {
    let handle = window.app_handle().clone();
    // scale 在建窗时就固定下来：`Resized` 给的是**物理**像素，而配置里存的是
    // `inner_size()` 那套逻辑像素。中途跨屏拖动会改 scale，但把用户拖出来的
    // 逻辑尺寸重新按新 DPI 折算反而会跳一次 —— 用建窗时的值最稳。
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Resized(size) = event {
            let Some(state) = handle.try_state::<crate::bridge::AppState>() else {
                return;
            };
            let width = size.width as f64 / scale;
            let height = size.height as f64 / scale;
            if width < MIN_WIDTH || height < MIN_HEIGHT {
                return;
            }
            state.launcher.remember_file_search_size(width, height);
        }
    });
}

/// 点系统关闭按钮 → 先把尺寸落盘，再放行关闭。
///
/// **不能只在 `Resized` 里写盘**：那条路径故意不落盘（拖一次写一次盘是浪费），
/// 所以关窗前必须有最后一次保存，否则用户调好的尺寸下次就没了。
fn install_close_requested(window: &tauri::WebviewWindow, app: AppHandle) {
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { .. } = event {
            if let Some(state) = app.try_state::<crate::bridge::AppState>() {
                state.launcher.flush_file_search_size();
            }
        }
    });
}

/// 关窗（`file-search:close`）。
pub fn close(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        if let Some(state) = app.try_state::<crate::bridge::AppState>() {
            state.launcher.flush_file_search_size();
        }
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 往文件搜索窗推一个事件（`file-search:status` 用，见 `mod.rs` 注释）。
pub fn emit_to_window(app: &AppHandle, event: &str, payload: serde_json::Value) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.emit(event, payload);
    }
}
