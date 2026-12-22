//! 快捷启动窗口（T-175）。
//!
//! 对应旧实现 `src/main/quick-launcher/window.ts`。一个 600×400 的无边框浮窗：
//! 不进任务栏、置顶、**失焦即隐藏**、再按快捷键重新亮出来。
//!
//! ## 窗口参数逐项对齐旧实现
//!
//! `window.ts:143-158`：`frame: false` / `transparent: true` /
//! `backgroundColor: '#00000000'` / `resizable: false` / `minimizable: false` /
//! `maximizable: false` / `show: false` / `skipTaskbar: true` / `alwaysOnTop: true`，
//! 尺寸 `600×400`（`window.ts:60-61`）。一个都不改 —— 这是用户按 `Alt+Space`
//! 一眼要认出来的那个东西。
//!
//! ## 为什么失焦隐藏要带「宽限期」
//!
//! Windows 的前台锁（foreground lock）让「刚 show 出来的窗口」在几十毫秒内
//! 可能先收到一次 `Focused(false)` 再收到 `Focused(true)`。旧实现为此叠了两层
//! （`window.ts:58-59`：`LAUNCHER_BLUR_CONFIRM_MS = 120` 延迟确认 +
//! `LAUNCHER_ACTIVATION_GRACE_MS = 250` 宽限期）。
//!
//! 这里等价实现，但换成**一个截止时刻**而不是两个定时器：`Focused(false)`
//! 到来时，如果还在宽限期内就忽略，否则隐藏。省掉定时器线程，行为一样。
//!
//! 少了这层会怎样：按 `Alt+Space` 窗口闪一下就没 —— 看起来像「快捷键坏了一半」，
//! 而且很难联想到是焦点竞争。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, WebviewWindowBuilder};

/// 窗口 label。`launcher:hide` 与建窗都按它找，改名要全改。
///
/// **同时要改 `capabilities/default.json` 的 `windows` 数组** —— 不在名单里的窗口
/// 拿不到 `core:event:*` 权限，`window.api.on('launcher:reset')` 会静默不生效，
/// 表现是「再按快捷键，上次的输入还在」。
pub const WINDOW_LABEL: &str = "launcher";

/// 尺寸与旧实现 `window.ts:60-61` 同值。
const WIDTH: f64 = 600.0;
const HEIGHT: f64 = 400.0;

/// 显示后的宽限期，期间忽略失焦事件（见模块头）。
const ACTIVATION_GRACE: Duration = Duration::from_millis(250);

/// 宽限期的截止时刻（进程内的单调时间戳毫秒）。
///
/// 用 `AtomicU64` 而不是 `Mutex<Instant>`：只有一个数字要读写，
/// 而在 `on_window_event` 回调（`'static`，可能来自任意线程）里读它必须是 Send+Sync。
static GRACE_UNTIL_MS: AtomicU64 = AtomicU64::new(0);

/// T-549：`create_and_show` 是否正在跑。
///
/// 为什么要它：`builder.build()` 同步跑在主线程，实测正常 230～340ms，但慢起来能到
/// 3 秒以上（见 T-549.md §三之二）。而动作是 `run_on_main_thread` 逐个执行的 ——
/// 用户在等待期间每按一次，就有一个 toggle 攒在队列里，build 一完成就串行执行，
/// 窗口刚 show 出来就被下一条 toggle 藏掉。用户看到的就是「按几次才出来」。
///
/// 创建期间直接忽略后续按键（**不是**排队、也不加 sleep 去抖）：
/// 正在建的那一次本来就会把窗口显示出来，用户要的结果已经达成了。
static CREATING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// `CREATING` 的 RAII 守卫 —— `create_and_show` 中途 `?` 返回也要复位，
/// 否则一次失败会让启动器永久「正在创建」，再也按不出来。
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

/// 单调时钟的基准点。委托给 `shortcut_hook::now_ms` —— **全进程必须同一份基准**，
/// 否则钩子线程打的时间戳和主线程比不了（T-549 的「按键发生在窗口出现之前」判定靠它）。
fn now_ms() -> u64 {
    crate::shortcut_hook::now_ms()
}

/// 窗口最近一次变为可见的时刻（[`now_ms`] 基准，0 = 从未显示过）。
///
/// T-549：配合 [`toggle_from_shortcut_at`] 丢弃「建窗期间积压」的按键。
static SHOWN_AT_MS: AtomicU64 = AtomicU64::new(0);

/// 切换窗口：可见就隐藏，不可见就显示。
///
/// 返回 `Ok(true)` = 现在可见，`Ok(false)` = 刚被隐藏。**与剪贴板面板同一套语义**
/// （`clipboard_window::toggle`），这样 `shortcuts.rs` 两边可以共用注册逻辑。
pub fn toggle(app: &AppHandle) -> Result<bool, String> {
    let started = Instant::now();
    // T-549：上一次按键还在建窗 —— 直接忽略，别把 toggle 攒成队列。
    if CREATING.load(Ordering::SeqCst) {
        crate::log::log_from("launcher", "切换：上一次建窗还没完成，忽略本次按键");
        return Ok(true);
    }
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        // T-549：这一条是「按了快捷键之后到底走哪条路」的唯一书面证据。
        // 之前整条路径一条日志都没有，用户报「3 秒才出来」时只能猜。
        crate::log::log_from(
            "launcher",
            &format!(
                "切换：窗口已存在 visible={visible}（查窗口 {}ms）",
                started.elapsed().as_millis()
            ),
        );
        if visible {
            hide(app)?;
            return Ok(false);
        }
        show_existing(&window)?;
        SHOWN_AT_MS.store(now_ms(), Ordering::SeqCst);
        crate::log::log_from(
            "launcher",
            &format!("复用已有窗口显示完成，共 {}ms", started.elapsed().as_millis()),
        );
        return Ok(true);
    }
    // 首次：要新建整个 WebView2 窗口。这条路径慢是已知的，慢在哪由下面的分段计时说。
    crate::log::log_from("launcher", "切换：窗口不存在，开始首次创建");
    create_and_show(app)?;
    SHOWN_AT_MS.store(now_ms(), Ordering::SeqCst);
    crate::log::log_from(
        "launcher",
        &format!("首次创建并显示完成，共 {}ms", started.elapsed().as_millis()),
    );
    Ok(true)
}

/// 隐藏窗口（`launcher:hide` 与失焦隐藏都走这里）。
///
/// 只 `hide`，**不 `close`**：关掉的话下次要重建窗口（WebView2 一整套进程组重来，
/// 白给几十 MB 和几百毫秒）。旧实现 `window.ts:82` 也是 `hide()`。
pub fn hide(app: &AppHandle) -> Result<(), String> {
    // 清掉宽限期：隐藏之后计时器不该继续「保护」一个看不见的窗口。
    GRACE_UNTIL_MS.store(0, Ordering::Relaxed);
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 让已有窗口重新出现：居中 → show → 抢焦点 → 通知渲染层清空输入。
fn show_existing(window: &tauri::WebviewWindow) -> Result<(), String> {
    // 每次都居中。旧实现 `window.ts:106` 是按光标所在屏算位置（`getAuxiliaryWindowBounds`），
    // 这里退化成居中：壳侧没有「光标在哪个屏」的现成数据，而居中至少不会飘到屏外。
    window.center().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    // `show` 只让窗口可见，**不抢焦点**（Windows 上尤其明显）；
    // 不 `set_focus` 的话输入框收不到键盘，用户打字打到原应用里去了。
    window.set_focus().map_err(|e| e.to_string())?;
    mark_grace();
    push_reset(window);
    Ok(())
}

/// 第一次显示：建窗口并显示。
fn create_and_show(app: &AppHandle) -> Result<(), String> {
    let _creating = CreatingGuard::enter();
    let t0 = Instant::now();
    // ── WebView2 环境：与主窗口完全一致 ──
    //
    // 这段理由与 `clipboard_window.rs:71-95` 完全相同，别在这里「简化」：
    // 不给 `data_directory` 会另起一整套浏览器进程组并写进真实目录（隔离失效）；
    // 给了目录却漏 `additional_browser_args`，在开了 CDP 的会话里会撞
    // `0x8007139F` 建不出窗口。
    let webview_data_dir = app
        .try_state::<crate::bridge::AppState>()
        .map(|state| state.data_dir.join("webview"))
        .ok_or_else(|| "AppState 未就绪，无法定位 WebView2 数据目录".to_string())?;

    // 注入 shim，否则启动器页面里没有 `window.api`，`launcher:get-config` 直接抛
    // `TypeError`，整棵 React 树挂掉 —— 窗口是一片空白。见 `shim.rs` 模块头。
    let shim_script = {
        let state = app
            .try_state::<crate::bridge::AppState>()
            .ok_or_else(|| "AppState 未就绪，无法生成注入脚本".to_string())?;
        crate::shim::script(&state.project_dir, state.is_dev)
    };
    // 注入的是整份桥接脚本，体积不小；它和建窗是两笔独立的账，分开记。
    crate::log::log_from(
        "launcher",
        &format!(
            "创建计时：shim 脚本生成 {}ms（{} 字节）",
            t0.elapsed().as_millis(),
            shim_script.len()
        ),
    );

    let mut builder =
        WebviewWindowBuilder::new(app, WINDOW_LABEL, crate::app_protocol::page_url("launcher.html"))
        .title("快速搜索")
        .inner_size(WIDTH, HEIGHT)
        // 固定版式：结果列表按行高排，能拉大只会留白。旧实现同样全 false。
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        // 不进任务栏、不出现在 Alt+Tab —— 它是浮层，不是窗口。
        .skip_taskbar(true)
        // 必须盖在用户正在打字的应用上面。
        .always_on_top(true)
        // 圆角与阴影由前端 CSS 画（`launcher/main.tsx` 根节点带 rounded-2xl）。
        .decorations(false)
        // T-329：理由同 `clipboard_window.rs` —— 不设 `shadow(false)`，DWM 会留一圈
        // 不可见阴影边框，客户区被往里推，四角出现白块。
        .shadow(false)
        .transparent(true)
        .data_directory(webview_data_dir)
        .initialization_script(&shim_script)
        // 先不显示，等下面 show —— 否则会看到一次白屏闪。
        .visible(false)
        .center();

    if let Some(args) = crate::webview_env::additional_browser_args() {
        builder = builder.additional_browser_args(&args);
    }

    let window = builder.build().map_err(|e| e.to_string())?;
    crate::log::log_from(
        "launcher",
        &format!("创建计时：builder.build 完成 {}ms", t0.elapsed().as_millis()),
    );

    // T-307：关掉 DWM 的系统圆角与 1px 边框色。理由同剪贴板面板 ——
    // 两者共用 `overlay_window::square_off`，别各写一份。必须在 `show()` 之前，
    // 否则会闪一帧系统圆角。
    crate::overlay_window::square_off(&window);

    install_blur_hide(&window);

    crate::log::log_from(
        "launcher",
        &format!("创建计时：装好窗口钩子 {}ms", t0.elapsed().as_millis()),
    );
    window.show().map_err(|e| e.to_string())?;
    crate::log::log_from(
        "launcher",
        &format!("创建计时：show 完成 {}ms", t0.elapsed().as_millis()),
    );
    window.set_focus().map_err(|e| e.to_string())?;
    crate::log::log_from(
        "launcher",
        &format!("创建计时：set_focus 完成 {}ms", t0.elapsed().as_millis()),
    );
    mark_grace();
    // 首帧还没渲染完时推事件会丢（渲染层的 useEffect 还没挂监听）。
    // 旧实现也是在 `show` 之后延迟 30 ms 才 `send('launcher:reset')`（`window.ts:180-191`）。
    // 这里同样不依赖推送：渲染层 mount 时会自己 `get-recent` + 聚焦输入框，
    // 所以丢一次 reset 只是「上次输入没清掉」，不影响能不能用。
    push_reset(&window);
    Ok(())
}

/// 装失焦隐藏。
///
/// 只在**建窗时**装一次 —— 重复 `on_window_event` 会让同一个事件触发 N 次，
/// 虽然幂等（都是 hide），但每多一次就多一个闭包持有 AppHandle。
fn install_blur_hide(window: &tauri::WebviewWindow) {
    let app = window.app_handle().clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(false) = event {
            // 宽限期内忽略：刚 show 出来的窗口在 Windows 前台锁下会先吃一次失焦。
            if now_ms() < GRACE_UNTIL_MS.load(Ordering::Relaxed) {
                return;
            }
            if let Err(error) = hide(&app) {
                crate::log::log_from("launcher", &format!("失焦隐藏失败: {error}"));
            }
        }
    });
}

fn mark_grace() {
    let until = now_ms() + ACTIVATION_GRACE.as_millis() as u64;
    GRACE_UNTIL_MS.store(until, Ordering::Relaxed);
}

/// 通知渲染层「窗口刚被唤起」：清空输入、清空结果、重新聚焦。
///
/// 事件名不带 `:msgpack` 后缀：渲染层 `main.tsx:205` 的
/// `window.api.on<null>('launcher:reset', ...)` 走普通 JSON 通道。
fn push_reset(window: &tauri::WebviewWindow) {
    let _ = window.emit("launcher:reset", serde_json::Value::Null);
}

/// 快捷键按下时的入口（`shortcuts.rs` 用）。
///
/// 单独包一层而不是直接暴露 `toggle`：注册失败时这里只记日志、**不 panic** ——
/// 一个被打不开的浮窗不该带倒整个应用。
pub fn toggle_from_shortcut(app: &AppHandle) {
    if let Err(error) = toggle(app) {
        crate::log::log_from("launcher", &format!("切换启动器窗口失败: {error}"));
    }
}

/// 快捷键专用入口，多一个「这次按键是什么时候按的」。
///
/// T-549：建窗（`builder.build`）卡住时，主线程处理不了新事件，按键会堆在
/// `run_on_main_thread` 队列里。build 一结束，它们就逐个执行 —— 第一个把窗口
/// show 出来，第二个立刻 hide 掉，第三个又 show。用户看到的就是「按几次才出来」。
///
/// 拦截方式：**按键时刻早于窗口最近一次出现的时刻** ⇒ 它按下去的时候用户还什么都没
/// 看到，那次按键的「意图」已经由建窗完成后那次 show 满足了，直接丢弃。
/// 不排队、不去抖、不 sleep。
pub fn toggle_from_shortcut_at(app: &AppHandle, hit_ms: u64) {
    let shown_at = SHOWN_AT_MS.load(Ordering::SeqCst);
    if shown_at != 0 && hit_ms < shown_at {
        crate::log::log_from(
            "launcher",
            &format!("丢弃按键：按下于 {hit_ms}ms，窗口已在 {shown_at}ms 出来（建窗期间积压）"),
        );
        return;
    }
    toggle_from_shortcut(app);
}
