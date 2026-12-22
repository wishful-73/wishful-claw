//! 剪贴板历史面板窗口（T-174）。
//!
//! 超标待拆分（2026-11-11，行数以实际为准）：按「窗口 vs 采集」拆成两个文件 ——
//! `clipboard/window.rs` 放 `toggle` / `show_existing` / `create_and_show` /
//! `push_refresh` / `notify_changed`（只管那个 420×560 的窗口怎么显隐、怎么把数据推给孩子）；
//! `clipboard/capture.rs` 放 `install_capture` / `flush_on_exit` / `ClipboardGate` /
//! `read_clipboard_text` / `clipboard_sequence_number` / `capture_image` /
//! `hex_lower` / `new_id` / `now_millis`（只管「什么时候、把什么写进历史」）。
//! 两边的接口只有一个：采集侧算完了调 `notify_changed(app)`。中间层不新增。
//! 未在本轮拆的原因：同 `pane/cdp.rs`，改动要重编 Rust 才能验，本轮不把未验证改动留树上。
//!
//! ## 职责
//!
//! 一个**独立的小窗口**，420×560，无边框、不进任务栏、失焦自动隐藏 ——
//! 与旧实现 `clipboard-enhancer.ts:585-600` 的 `BrowserWindow` 参数逐项对应。
//!
//! ## 为什么用窗口而不是在主窗口里画一层浮层
//!
//! 旧实现就是独立窗口，且必须是：面板要「盖在别的应用上面、并且抢焦点」，
//! 在主窗口内做浮层的话，主窗口被别家应用遮住时面板也跟着看不见。
//! 也只有独立窗口才能在隐藏时把焦点干净地交回原应用。
//!
//! ## 窗口只在第一次显示时才建
//!
//! 旧实现是懒建（`main.tsx:585` `new BrowserWindow` 在 `createClipboardWindow` 里，
//! 只在快捷键第一次按下时走）。照抄：不预热。少一个常驻 WebView 就少几十 MB
//! —— 本仓主线是内存问题，这条别改成「启动就建好，响应更快」。
//!
//! ## 已知差距（相对旧实现）
//!
//! 旧实现 `clipboard:copy` 之后会模拟 Ctrl+V 把内容直接打进原应用。壳侧没有
//! 前景窗口追踪（`previousForegroundWindow`），硬模拟会往错的地方打字，
//! 所以现在只「写进剪贴板 + 隐藏面板」，用户自己按 Ctrl+V。
//! 见 `clipboard.rs::copy_entry` 的注释。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde_json::Value as JsonValue;
use tauri::{AppHandle, Manager, WebviewWindowBuilder};

/// 窗口 label。`hide` / 显示切换都按它找窗口，改名要全改。
pub const WINDOW_LABEL: &str = "clipboard";

/// 面板尺寸。旧实现 `clipboard-enhancer.ts:566-567` 同值。
const WIDTH: f64 = 420.0;
const HEIGHT: f64 = 560.0;

/// T-677：首次建窗是否正在进行。
///
/// 与 launcher/window.rs 的 CREATING 同一套语义：建窗是主线程同步走完的，
/// 期间用户再按快捷键会堆在 run_on_main_thread 队列里，建完立刻把刚显示的
/// 面板 toggle 藏掉。创建期间直接忽略重复按键，避免这种「按几次才出来」。
static CREATING: AtomicBool = AtomicBool::new(false);

/// T-677：面板最近一次显示完成的时刻（[`shortcut_hook::now_ms`] 基准，0 = 从未显示）。
///
/// 配合 [`toggle_from_shortcut_at`] 丢弃「建窗期间积压」的按键。
static SHOWN_AT_MS: AtomicU64 = AtomicU64::new(0);

struct CreatingGuard;

impl CreatingGuard {
    fn enter() -> Self {
        CREATING.store(true, Ordering::SeqCst);
        CreatingGuard
    }
}

impl Drop for CreatingGuard {
    fn drop(&mut self) {
        CREATING.store(false, Ordering::SeqCst);
    }
}

/// 隐藏面板（如果开着）。
///
/// T-333：双击条目粘贴后必须调一次 —— 旧实现 `clipboard-enhancer.ts:419` 是
/// `clipboardWindow?.hide()`。不隐藏的话面板会盖在刚粘好的内容上面，
/// 用户还得自己按一下快捷键关掉。
///
/// 窗口不存在或本来就不可见时静默返回 —— 这条链路不该因为「面板已经关了」而报错。
pub fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.hide();
    }
}

/// 显示面板；已经显示就隐藏（同一个快捷键切换）。
///
/// 返回 `Ok(true)` 表示「现在可见」，`Ok(false)` 表示「刚被隐藏」。
pub fn toggle(app: &AppHandle) -> Result<bool, String> {
    if CREATING.load(Ordering::SeqCst) {
        crate::log::log_from("clipboard", "切换：上一次建窗还没完成，忽略本次按键");
        return Ok(true);
    }
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        if visible {
            window.hide().map_err(|e| e.to_string())?;
            return Ok(false);
        }
        // T-333：**必须在 show 之前记住前台窗口** —— show + set_focus 之后前台就是
        // 我们自己了，那时再问「刚才用户在哪」只能得到 Wishful Claw。
        remember_previous_window(app);
        show_existing(app, &window)?;
        SHOWN_AT_MS.store(crate::shortcut_hook::now_ms(), Ordering::SeqCst);
        return Ok(true);
    }
    // 建窗路径同理，且要放在 `create_and_show` 之前：建窗本身也会抢焦点。
    remember_previous_window(app);
    create_and_show(app)?;
    SHOWN_AT_MS.store(crate::shortcut_hook::now_ms(), Ordering::SeqCst);
    Ok(true)
}

/// 快捷键专用入口，多一个「这次按键是什么时候按的」（T-677，与 launcher 同款）。
///
/// 建窗抢主线程时，后续按键会堆在 `run_on_main_thread` 队列里；等 `create_and_show`
/// 返回、窗口已经显示出来后再逐条执行，把刚出现的面板又 toggle 藏掉。
/// 判据不是阈值/去抖：按键时刻早于窗口最近一次显示完成的时刻，就说明按下去时
/// 用户还没看到面板，这次意图已经由那次显示满足，直接丢弃。
pub fn toggle_from_shortcut_at(app: &AppHandle, hit_ms: u64) {
    let shown_at = SHOWN_AT_MS.load(Ordering::SeqCst);
    if shown_at != 0 && hit_ms < shown_at {
        crate::log::log_from(
            "clipboard",
            &format!("丢弃按键：按下于 {hit_ms}ms，面板已在 {shown_at}ms 显示（建窗期间积压）"),
        );
        return;
    }
    if let Err(error) = toggle(app) {
        crate::log::log_from("clipboard", &format!("切换剪贴板面板失败: {error}"));
    }
}

/// 把当前前台窗口存进 `AppState.clipboard_prev_window`（T-333）。
///
/// 拿不到就存 0 —— `paste_to_previous_window` 把 0 当成「没有目标」，
/// 此时只写剪贴板、不发按键。**宁可少做一步，也不往错窗口里打字。**
fn remember_previous_window(app: &AppHandle) {
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        return;
    };
    let hwnd = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
    state
        .clipboard_prev_window
        .store(hwnd.0 as isize, std::sync::atomic::Ordering::SeqCst);
}

/// 让已有窗口重新出现。
///
/// 三步都不能省：
/// - `show` 只是「可见」，在 Windows 上**不抢焦点**
/// - `set_focus` 才把键盘焦点拿过来，否则面板打开但按键还在原应用里
/// - `center` 每次显示都居中 —— 旧实现 `:576` 是 `setBounds(bounds)` 按光标位置算，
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
    let _creating = CreatingGuard::enter();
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
        WebviewWindowBuilder::new(app, WINDOW_LABEL, crate::app_protocol::page_url("clipboard.html"))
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
            // T-329：`shadow(false)` 必须跟着 `decorations(false)` 一起设。
            //
            // 2026-11-16 实测（对照实验窗）：不设这一项时，Windows 仍会给窗口
            // 留一圈**不可见的阴影边框**，客户区被往里推 —— 本窗口
            // `rect=435x569` 而 `client=420x560`，多出 15x9（同机器上主窗也是
            // 这个偏移）。那一圈由 DWM 涂成浅灰，表现出来就是「圆角外还有一层
            // 灰边、四角有白块」。设了 `shadow(false)` 的实验窗一律
            // `rect == client`，四角干净。
            .shadow(false)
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

    // T-307：把窗口轮廓的所有权从 DWM 收回来（系统圆角 + 1px 边框色都与 CSS 的
    // 16px 圆弧岔开）。必须在 `build()` 之后、`show()` 之前 —— 亮出来再改会看到
    // 一帧系统圆角。
    crate::overlay_window::square_off(&window);

    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    // 首帧渲染完成前推事件会丢（渲染层的 useEffect 还没挂监听）。
    // 旧实现也是等 `did-finish-load` + 100ms（`:627-631`）—— 这里交给前端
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
//
// T-177：注册动作整体搬到 `shortcuts.rs`。
//
// 原来的 `register_shortcuts` 在这里自己调 `app.global_shortcut().unregister_all()`，
// 而那是个**全局清空**。主窗口快捷键（T-177）一旦也走同款写法，两个模块就会
// 互相抹掉对方的键位 —— 用户改一次主窗口键位，`Ctrl+Shift+V` 就静默失效。
// 现在唯一入口是 `shortcuts::apply()`，它读两份配置、清空一次、按顺序全注册。

// ─────────────────────────── 轮询捕获 ───────────────────────────

/// 文本轮询间隔。旧实现 `clipboard-enhancer.ts` 是 250 ms —— 再慢会出现「复制完
/// 马上切面板，最后一条还没进列表」的观感问题，再快只是白烧 CPU。
///
/// T-266 之后这条不再意味着「每 250 ms 抢一次锁」：绝大多数轮次被序列号闸
/// 挡在 `GetClipboardSequenceNumber` 上（纯读内核计数器，不碰锁）。
const TEXT_POLL_MS: u64 = 250;

/// 图片轮询间隔。读图要解码 PNG，比读文本贵得多，1 s 足够。
///
/// T-266 同理：序列号没变就整轮跳过，不会每秒去抢锁。
const IMAGE_POLL_MS: u64 = 1000;

/// 内容变了之后**再等这么久**才真去读（T-266）。
///
/// ## 为什么必须有这个延迟
///
/// 序列号闸只能挡「内容没变」的轮次。但复制的瞬间序列号**一定会变**，
/// 那一轮必然要读 —— 而「复制 → 切到输入框 → Ctrl+V」恰好就在这条时间线上，
/// 实测过的失败正是这个窗口：
///
/// ```
/// t=0ms    用户 Ctrl+C
/// t=~10ms  轮询发现序列号变了，开始抢剪贴板锁（arboard 重试 5×5ms ≈ 25ms）
/// t=~50ms  用户 Ctrl+V  ⇒ 剪贴板被占 ⇒ 粘贴失败，静默无反应
/// t=~300ms 下一轮读到内容，锁释放
/// t=~1s    用户再按 Ctrl+V ⇒ 成功
/// ```
///
/// 等 150 ms 再读，就把「粘贴」这个瞬间让过去：内容晚 150 ms 进历史列表
/// 完全无感（用户还没切到剪贴板面板），但粘贴不再被吃掉。
///
/// 这是拿「列表延迟」换「粘贴可用性」——粘贴是主路径，列表是辅助功能，
/// 该让路的是列表。
const SETTLE_MS: u64 = 150;

/// 落盘间隔。复制一次写一次盘太浪费（拖动截图会连续产生多条），
/// 攒够 30 s 刷一次；退出时另有一次强制刷（见 [`flush_on_exit`]）。
const FLUSH_INTERVAL_MS: u64 = 30_000;

/// 装捕获线程。
///
/// 用裸 `std::thread` 而不是 `tauri::async_runtime::spawn`：`arboard` 的读写
/// **全是同步阻塞**的（Windows 上要抢剪贴板锁），放进 async 运行时会堵住
/// 执行器上的其它任务。一个专用线程最省事，也最容易推理。
pub fn install_capture(app: AppHandle) {
    // T-185 二分开关：这三条线程是壳里唯一高频调 Win32 的代码
    // （文本 250 ms / 图片 1 s / 落盘 30 s），也是「启动后静默 60 秒崩溃」的
    // 头号嫌疑之一 —— 崩溃那一刻壳已经 60 秒没有任何业务日志。
    // 设 `WISHFUL_CLAW_DISABLE_CLIPBOARD_CAPTURE=1` 可整块关掉，
    // 用来一次性摘清「是不是剪贴板」。默认开，不影响正常使用。
    if std::env::var("WISHFUL_CLAW_DISABLE_CLIPBOARD_CAPTURE")
        .map(|v| !v.trim().is_empty() && v.trim() != "0")
        .unwrap_or(false)
    {
        crate::log::log_from(
            "clipboard",
            "捕获线程被 WISHFUL_CLAW_DISABLE_CLIPBOARD_CAPTURE 关闭（T-185 二分用）",
        );
        return;
    }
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
        .spawn(move || {
            // T-266：序列号闸 + 静默期，绝大多数轮次不碰剪贴板锁
            let mut gate = ClipboardGate::default();
            loop {
                std::thread::sleep(std::time::Duration::from_millis(TEXT_POLL_MS));
                if !text_store.enabled() {
                    continue;
                }
                if !gate.should_read() {
                    continue;
                }
                if let Some(text) = read_clipboard_text() {
                    let now = now_millis();
                    if text_store.push_text(&text, new_id(now), now) {
                        crate::clipboard_window::notify_changed(&text_thread_app);
                    }
                }
            }
        })
        .ok();

    let image_thread_app = app.clone();
    let image_store = std::sync::Arc::clone(&store);
    let image_dir = data_dir.clone();
    std::thread::Builder::new()
        .name("clipboard-capture-image".to_string())
        .spawn(move || {
            let mut gate = ClipboardGate::default();
            loop {
                std::thread::sleep(std::time::Duration::from_millis(IMAGE_POLL_MS));
                if !image_store.enabled() {
                    continue;
                }
                if !gate.should_read() {
                    continue;
                }
                let Some((file, width, height)) = capture_image(&image_dir) else {
                    continue;
                };
                let now = now_millis();
                if image_store.push_image(&file, width, height, new_id(now), now) {
                    crate::clipboard_window::notify_changed(&image_thread_app);
                }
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

/// 剪贴板轮询的序列号闸（T-266）。
///
/// ## 它是干什么的
///
/// Windows 的剪贴板打开是**排他**的：谁 `OpenClipboard` 成功，别人就失败。
/// 原来的轮询每 250 ms 无条件 `arboard::Clipboard::new()` + `get_text()`，
/// 每轮占锁 25 ms 左右 —— 用户按 Ctrl+V 那一刻撞上就静默失败。
///
/// ## 两道闸
///
/// 1. **序列号闸**：`GetClipboardSequenceNumber()` 纯读内核计数器，**不碰锁**。
///    值没变 ⇒ 内容没动过 ⇒ 整轮跳过，一次锁都不抢。
/// 2. **静默期**：序列号变了**还不立刻读**，先记下变化时刻，等 `SETTLE_MS`
///    之后才真去读。这样「复制 → 立刻粘贴」那段最危险的窗口完全让开。
///
/// 两道都过不了就返回 `false`（表示「这轮不用读」），调用方直接跳过。
#[derive(Default)]
struct ClipboardGate {
    /// 上一次**成功读到**时的序列号。
    seen: u32,
    /// 序列号刚刚变化、还没到静默期的时刻（毫秒时间戳，0 = 无待办）。
    pending_since: u64,
}

impl ClipboardGate {
    /// 这轮该不该去碰剪贴板。
    fn should_read(&mut self) -> bool {
        let Some(seq) = clipboard_sequence_number() else {
            // 序列号拿不到（极老的系统 / 调用失败）：退回老行为，
            // 宁可偶尔抢锁，也不能永远漏内容。
            return true;
        };

        if seq == self.seen {
            // 内容没变：这是绝大多数轮次走的路，不碰锁
            self.pending_since = 0;
            return false;
        }

        let now = now_millis() as u64;
        if self.pending_since == 0 {
            // 刚发现变化 —— 先只记时刻，把「粘贴」那一瞬间让过去
            self.pending_since = now;
            return false;
        }
        if now.saturating_sub(self.pending_since) < SETTLE_MS {
            // 还在静默期
            return false;
        }

        // 静默期已过，可以读了。先记 seen —— 读失败也不该无限重试抢锁，
        // 下一轮序列号若再变（新内容）自然会重开一次。
        self.seen = seq;
        self.pending_since = 0;
        true
    }
}

/// 读系统剪贴板文本。读不到 / 空 → `None`。
///
/// 是否该读由调用方的 [`ClipboardGate`] 决定（T-266），这里只管读。
fn read_clipboard_text() -> Option<String> {
    let mut clipboard = arboard::Clipboard::new().ok()?;
    let text = clipboard.get_text().ok()?;
    if text.is_empty() {
        return None;
    }
    Some(text)
}

/// 当前剪贴板内容的序列号。**只读，不打开剪贴板**。
///
/// 这是整个修复的关键：`GetClipboardSequenceNumber` 只查一个内核计数器，
/// 不需要 `OpenClipboard`，因此**永远不会**和用户正在粘贴的进程抢锁。
///
/// 每次剪贴板内容变化这个值都会变，所以「相等」等价于「内容没动过」。
#[cfg(target_os = "windows")]
fn clipboard_sequence_number() -> Option<u32> {
    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
    let n = unsafe { GetClipboardSequenceNumber() };
    if n == 0 { None } else { Some(n) }
}

#[cfg(not(target_os = "windows"))]
fn clipboard_sequence_number() -> Option<u32> {
    None
}

/// 抓一张剪贴板图片并落盘，返回 `(文件名, 宽, 高)`。
///
/// **文件名按内容哈希**（旧实现 `clipboard-enhancer.ts:247` 同款）：
/// 同一张图重复复制会落到同一个文件，去重靠文件名就够，不需要再算一次内容指纹。
///
/// 与文本同理（T-266）：是否该读由 [`ClipboardGate`] 决定 —— 图片要拷几 MB
/// 像素，占锁时间比读文本更长，撞上粘贴的概率更高。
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

    // 按月分目录（T-597）：`clipboard-images/{yyyy-MM}/{hash}.png`。
    // 平铺的话 T-597 的按期老化只能扫一整个目录的 mtime，且目录里条目无上限；
    // 分月之后淘汰可以直接按目录整块删，老条目（平铺的）照样读得出来，不迁移。
    let month = current_month();
    let images_dir = data_dir.join(IMAGE_DIR_NAME).join(&month);
    let target = images_dir.join(&name);
    // 已经存在就是同一张图，不用重写。
    if !target.is_file() {
        std::fs::create_dir_all(&images_dir).ok()?;
        std::fs::write(&target, &png).ok()?;
    }

    // 条目里存的是相对路径 `2026-12/xxx.png`，渲染层原样透传、壳侧按它解析。
    Some((
        format!("{month}/{name}"),
        image.width as u32,
        image.height as u32,
    ))
}

/// 本地时间的 `yyyy-MM`。与 `image.rs:127` / `screenshots/` 同一口径 ——
/// 用 UTC 会让本地 8 点以后的图落进「下个月」。
fn current_month() -> String {
    chrono::Local::now().format("%Y-%m").to_string()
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

/// 条目 id。旧实现 `clipboard-enhancer.ts:243` 是 `${Date.now()}-${random}`。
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
