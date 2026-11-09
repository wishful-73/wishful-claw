//! 剪贴板历史面板窗口（T-174）。
//!
//! ## 职责
//!
//! 一个**独立的小窗口**，420×560，无边框、不进任务栏、失焦自动隐藏 ——
//! 与主仓 `clipboard-enhancer.ts:585-600` 的 `BrowserWindow` 参数逐项对应。
//!
//! ## 为什么用窗口而不是在主窗口里画一层浮层
//!
//! 主仓就是独立窗口，且必须是：面板要「盖在别的应用上面、并且抢焦点」，
//! 在主窗口内做浮层的话，主窗口被别家应用遮住时面板也跟着看不见。
//! 也只有独立窗口才能在隐藏时把焦点干净地交回原应用。
//!
//! ## 窗口只在第一次显示时才建
//!
//! 主仓是懒建（`main.tsx:585` `new BrowserWindow` 在 `createClipboardWindow` 里，
//! 只在快捷键第一次按下时走）。照抄：不预热。少一个常驻 WebView 就少几十 MB
//! —— 本仓主线是内存问题，这条别改成「启动就建好，响应更快」。
//!
//! ## 已知差距（相对主仓）
//!
//! 主仓 `clipboard:copy` 之后会模拟 Ctrl+V 把内容直接打进原应用。壳侧没有
//! 前景窗口追踪（`previousForegroundWindow`），硬模拟会往错的地方打字，
//! 所以现在只「写进剪贴板 + 隐藏面板」，用户自己按 Ctrl+V。
//! 见 `clipboard.rs::copy_entry` 的注释。

use serde_json::Value as JsonValue;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// 窗口 label。`hide` / 显示切换都按它找窗口，改名要全改。
pub const WINDOW_LABEL: &str = "clipboard";

/// 面板尺寸。主仓 `clipboard-enhancer.ts:566-567` 同值。
const WIDTH: f64 = 420.0;
const HEIGHT: f64 = 560.0;

/// 显示面板；已经显示就隐藏（同一个快捷键切换）。
///
/// 返回 `Ok(true)` 表示「现在可见」，`Ok(false)` 表示「刚被隐藏」。
pub fn toggle(app: &AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        if visible {
            window.hide().map_err(|e| e.to_string())?;
            return Ok(false);
        }
        show_existing(app, &window)?;
        return Ok(true);
    }
    create_and_show(app)?;
    Ok(true)
}

/// 让已有窗口重新出现。
///
/// 三步都不能省：
/// - `show` 只是「可见」，在 Windows 上**不抢焦点**
/// - `set_focus` 才把键盘焦点拿过来，否则面板打开但按键还在原应用里
/// - `center` 每次显示都居中 —— 主仓 `:576` 是 `setBounds(bounds)` 按光标位置算，
///   这里退化成居中：没有前景窗口/光标坐标信息，居中至少不会飘到屏外
fn show_existing(app: &AppHandle, window: &tauri::WebviewWindow) -> Result<(), String> {
    window.center().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    push_refresh(app);
    Ok(())
}

/// 第一次显示：建窗口并显示。
fn create_and_show(app: &AppHandle) -> Result<(), String> {
    // ── WebView2 环境：与主窗口**参数完全一致**，共享同一个目录 ──
    //
    // 2026-11-09 实测踩到两次，两个坑叠在一起：
    //
    // ① 不给 `data_directory` 时 Tauri 回落到 `app_local_data_dir()` =
    //    `%LOCALAPPDATA%\com.wishfulwork.desktop`，壳一开面板就多出**一整套**
    //    浏览器进程组（browser/gpu/network/storage/renderer，实测 5 个），
    //    IndexedDB / LocalStorage / Cookies 全写进真实目录 —— 隔离数据目录就废了。
    // ② 给了 `data_directory(<data_dir>/webview)`（跟主窗口同目录）却撞上
    //    `HRESULT(0x8007139F)`「组或资源的状态不是执行请求操作的正确状态」，
    //    窗口直接建不出来。根因：wry 在没有 `environment` 时会**再调一次**
    //    `CreateCoreWebView2EnvironmentWithOptions`（`wry .../webview2/mod.rs:139`），
    //    而主窗口那份带 `--remote-debugging-port`，同目录参数不一致 ⇒ WebView2 拒绝。
    //
    // WebView2 允许同一个 user data folder 被多次打开，**前提是所有参数一致**
    // （data folder + browser arguments + options）。所以这里两样都要跟主窗口对齐：
    //
    // - 目录：取 `AppState.data_dir.join("webview")`，与 `main.rs` 同一处 SSoT，
    //   不重算 —— 隔离逻辑（含 T-052 的 `-dev` 改写）只有那一份。
    // - 参数：调 `webview_env::additional_browser_args()`，与主窗口同一个函数。
    //   漏了这条就会在开 CDP 的会话里建不出面板（而关掉 CDP 又正常，极难定位）。
    //
    // 想真正复用一个 `ICoreWebView2Environment`（`with_environment`）做不到：
    // tauri 2.12.5 的公开 `Webview` 没暴露 `environment()`，且 COM 指针不满足
    // `Send + Sync`，进不了 `OnceLock`/`static`（2026-11-09 编译实测）。
    let webview_data_dir = app
        .try_state::<crate::bridge::AppState>()
        .map(|state| state.data_dir.join("webview"))
        .ok_or_else(|| "AppState 未就绪，无法定位 WebView2 数据目录".to_string())?;

    // 注入脚本与主窗口同一份（`shim::script`）。缺了它面板一片空白。
    // `project_dir` / `is_dev` 也从 AppState 取，别再算一遍 —— 判据只有 `main.rs` 那份。
    let shim_script = {
        let state = app
            .try_state::<crate::bridge::AppState>()
            .ok_or_else(|| "AppState 未就绪，无法生成注入脚本".to_string())?;
        crate::shim::script(&state.project_dir, state.is_dev)
    };

    let mut builder =
        WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("clipboard.html".into()))
            .title("剪贴板历史")
            .inner_size(WIDTH, HEIGHT)
            // 不允许缩放 —— 面板是固定版式的列表，拉大只会留白。
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            // 不进任务栏、不出现在 Alt+Tab。这是「浮层」而不是「窗口」的关键。
            .skip_taskbar(true)
            // 置顶：面板要盖在用户正在打字的应用上面。
            .always_on_top(true)
            // 无系统边框，圆角与阴影都由前端 CSS 画（`main.tsx:196` 的 `rounded-2xl`）。
            .decorations(false)
            .transparent(true)
            // 与主窗口用同一个 WebView2 用户数据目录。见上面那段说明。
            .data_directory(webview_data_dir)
            // ⚠️ 必须注入 shim，否则面板里没有 `window.api`。
            //
            // 2026-11-09 实测：漏了这行时窗口能建出来、日志写着「显示面板」，
            // 但页面是**一片空白** —— `main.tsx:87` 调 `window.api.invoke`
            // 直接抛 `TypeError`，React 整棵树挂掉。日志里没有任何错误，
            // 只能靠 CDP 才能看见。任何跑本仓前端的窗口都要有这一行。
            .initialization_script(&shim_script)
            // 先不显示，等下面 `show` 再亮 —— 否则会看到一次白屏闪。
            .visible(false)
            .center();

    // 与主窗口同一份参数（含 CDP 端口）。不设的话同目录上会撞 0x8007139F。
    if let Some(args) = crate::webview_env::additional_browser_args() {
        builder = builder.additional_browser_args(&args);
    }

    let window = builder.build().map_err(|e| e.to_string())?;

    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    // 首帧渲染完成前推事件会丢（渲染层的 useEffect 还没挂监听）。
    // 主仓也是等 `did-finish-load` + 100ms（`:627-631`）—— 这里交给前端
    // 自己在 mount 时 invoke 一次 `get-history`，不依赖推送，所以不需要等。
    Ok(())
}

/// 推一次「历史变了」+「主题可能变了」给面板。
///
/// 只在窗口存在时推。事件名**不带 `:msgpack` 后缀**：
/// `main.tsx:94` 的 `window.api.on('clipboard:history-updated', ...)` 走的是普通
/// JSON 通道，与 `clipboard:get-history` 的 invoke 一致（这两条在
/// `messagepack-channel-routing.ts` 里都不在 MessagePack 名单内）。
fn push_refresh(app: &AppHandle) {
    use tauri::Emitter;
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return;
    };
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        return;
    };
    let entries: JsonValue = state.clipboard.snapshot_json();
    let _ = window.emit("clipboard:history-updated", entries);
    let _ = window.emit("clipboard:theme-refresh", JsonValue::Null);
}

/// 捕获到新内容时推给面板（面板正在显示才有意义）。
///
/// 由轮询线程调用。窗口不存在 / 不可见时**什么都不做** —— 不值得为一次
/// 不可见的更新去序列化整份历史。
pub fn notify_changed(app: &AppHandle) {
    use tauri::Emitter;
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return;
    };
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        return;
    };
    let _ = window.emit("clipboard:history-updated", state.clipboard.snapshot_json());
}

// ─────────────────────────── 快捷键 ───────────────────────────

/// 注册快捷键。返回是否成功。
///
/// **失败不致命**：`Ctrl+Shift+V` 常被输入法 / 其它工具占用，注册失败时用户
/// 至少还能从托盘或设置里改一个键，不能因为注册不上就让启动失败。
///
/// `accelerators` 来自配置 —— 用户可以在设置面板里改。空列表表示「全都不要」，
/// 此时直接返回 `true`（没有要注册的，不算失败）。
pub fn register_shortcuts(app: &AppHandle, accelerators: &[String]) -> bool {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    let manager = app.global_shortcut();
    // 先全清 —— 改配置时会重进这里，不清的话旧键位还留着。
    let _ = manager.unregister_all();

    let mut all_ok = true;
    for raw in accelerators {
        let Ok(shortcut) = raw.parse::<Shortcut>() else {
            crate::log::log_from("clipboard", &format!("快捷键 `{raw}` 解析失败，已跳过"));
            all_ok = false;
            continue;
        };
        let app_for_handler = app.clone();
        let result = manager.on_shortcut(shortcut, move |_app, _shortcut, event| {
            // 只认按下。不判的话按住不放会反复触发，面板一开一关地闪。
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if let Err(error) = toggle(&app_for_handler) {
                crate::log::log_from("clipboard", &format!("切换剪贴板面板失败: {error}"));
            }
        });
        if let Err(error) = result {
            crate::log::log_from(
                "clipboard",
                &format!("快捷键 `{raw}` 注册失败（可能被别的程序占用）: {error}"),
            );
            all_ok = false;
        }
    }
    all_ok
}

// ─────────────────────────── 轮询捕获 ───────────────────────────

/// 文本轮询间隔。主仓 `clipboard-enhancer.ts` 是 250 ms —— 再慢会出现「复制完
/// 马上切面板，最后一条还没进列表」的观感问题，再快只是白烧 CPU。
const TEXT_POLL_MS: u64 = 250;

/// 图片轮询间隔。读图要解码 PNG，比读文本贵得多，1 s 足够。
const IMAGE_POLL_MS: u64 = 1000;

/// 落盘间隔。复制一次写一次盘太浪费（拖动截图会连续产生多条），
/// 攒够 30 s 刷一次；退出时另有一次强制刷（见 [`flush_on_exit`]）。
const FLUSH_INTERVAL_MS: u64 = 30_000;

/// 装捕获线程。
///
/// 用裸 `std::thread` 而不是 `tauri::async_runtime::spawn`：`arboard` 的读写
/// **全是同步阻塞**的（Windows 上要抢剪贴板锁），放进 async 运行时会堵住
/// 执行器上的其它任务。一个专用线程最省事，也最容易推理。
pub fn install_capture(app: AppHandle) {
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        crate::log::log_from("clipboard", "AppState 未就绪，捕获线程未启动");
        return;
    };
    let store = std::sync::Arc::clone(&state.clipboard);
    let data_dir = state.data_dir.clone();

    let text_thread_app = app.clone();
    let text_store = std::sync::Arc::clone(&store);
    std::thread::Builder::new()
        .name("clipboard-capture-text".to_string())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(TEXT_POLL_MS));
            if !text_store.enabled() {
                continue;
            }
            if let Some(text) = read_clipboard_text() {
                let now = now_millis();
                if text_store.push_text(&text, new_id(now), now) {
                    crate::clipboard_window::notify_changed(&text_thread_app);
                }
            }
        })
        .ok();

    let image_thread_app = app.clone();
    let image_store = std::sync::Arc::clone(&store);
    let image_dir = data_dir.clone();
    std::thread::Builder::new()
        .name("clipboard-capture-image".to_string())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(IMAGE_POLL_MS));
            if !image_store.enabled() {
                continue;
            }
            let Some((file, width, height)) = capture_image(&image_dir) else {
                continue;
            };
            let now = now_millis();
            if image_store.push_image(&file, width, height, new_id(now), now) {
                crate::clipboard_window::notify_changed(&image_thread_app);
            }
        })
        .ok();

    // 落盘线程。
    let flush_store = std::sync::Arc::clone(&store);
    std::thread::Builder::new()
        .name("clipboard-flush".to_string())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(FLUSH_INTERVAL_MS));
            flush_store.flush(&data_dir);
        })
        .ok();

    crate::log::log_line("剪贴板捕获已启动");
}

/// 退出前强制刷一次盘。
///
/// 不刷的话，最后 30 s 内复制的东西会丢 —— 用户复制完直接关应用，很常见。
pub fn flush_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<crate::bridge::AppState>() {
        state.clipboard.flush(&state.data_dir);
    }
}

/// 读系统剪贴板文本。读不到 / 空 → `None`。
fn read_clipboard_text() -> Option<String> {
    // `arboard::Clipboard::new()` 每次都要拿剪贴板锁；失败（被别的进程占着）
    // 就直接跳过这一轮，下一轮再来。
    let mut clipboard = arboard::Clipboard::new().ok()?;
    let text = clipboard.get_text().ok()?;
    if text.is_empty() {
        return None;
    }
    Some(text)
}

/// 抓一张剪贴板图片并落盘，返回 `(文件名, 宽, 高)`。
///
/// **文件名按内容哈希**（主仓 `clipboard-enhancer.ts:247` 同款）：
/// 同一张图重复复制会落到同一个文件，去重靠文件名就够，不需要再算一次内容指纹。
fn capture_image(data_dir: &std::path::Path) -> Option<(String, u32, u32)> {
    use image::ImageEncoder as _;

    let mut clipboard = arboard::Clipboard::new().ok()?;
    let image = clipboard.get_image().ok()?;
    if image.width == 0 || image.height == 0 {
        return None;
    }

    // 剪贴板给的是 RGBA8，直接编 PNG —— 不转 `image::RgbaImage` 再存，
    // 少一次全量复制（图可能几十 MB）。
    let mut png = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut png);
    encoder
        .write_image(
            &image.bytes,
            image.width as u32,
            image.height as u32,
            image::ExtendedColorType::Rgba8,
        )
        .ok()?;

    // 内容哈希取名：同一帧重复捕获落同一个文件。
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(&png);
    let name = format!("{}.png", hex_lower(&digest[..16]));

    let images_dir = data_dir.join(IMAGE_DIR_NAME);
    let target = images_dir.join(&name);
    // 已经存在就是同一张图，不用重写。
    if !target.is_file() {
        std::fs::create_dir_all(&images_dir).ok()?;
        std::fs::write(&target, &png).ok()?;
    }

    Some((name, image.width as u32, image.height as u32))
}

/// 图片目录名。与 `clipboard.rs` 的 `IMAGES_DIR_NAME` 必须一致。
const IMAGE_DIR_NAME: &str = "clipboard-images";

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// 条目 id。主仓 `clipboard-enhancer.ts:243` 是 `${Date.now()}-${random}`。
///
/// 这里加一个进程内自增序号：同一毫秒内连着复制两次时，`random` 有极小概率
/// 撞上，撞了就 `delete` 一条带走两条。自增是确定性的，零成本。
fn new_id(now: i64) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{now}-{seq}")
}

/// 当前毫秒时间戳。
fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
