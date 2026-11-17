//! 全局快捷键的**唯一注册入口**（T-174 剪贴板 + T-177 主窗口）。
//!
//! ## 为什么必须合成一个入口
//!
//! `tauri-plugin-global-shortcut` 的 `unregister_all()` 是**全局清空**，不是按窗口
//! 清空。所以「剪贴板注册一次、主窗口再注册一次」时，后注册的会把先注册的整组
//! 抹掉 —— 用户改一次主窗口键位，`Ctrl+Shift+V` 就静默失效，反之亦然。
//!
//! 两个模块各持一份配置（`clipboard_history::Store` / `main_window_config::Store`），
//! 但**注册动作只能有一份**：这里读两份配置，清空一次，按顺序全注册。
//!
//! ## 谁该调用
//!
//! - 启动时（`main.rs` setup 里）
//! - 任一配置被改时（`clipboard:update-config` / `main-window:update-config`）
//!
//! 不要在任何别处直接调 `app.global_shortcut()`。

use tauri::{AppHandle, Manager};

use crate::bridge::AppState;
/// 本次注册的结果。
///
/// 拆成三块而不是一个 bool：每个面板都要回自己的 `shortcutRegistered` 给渲染层
/// （主仓 `MainWindowConfigUpdateResult` / `launcher:update-config`），
/// 而剪贴板那边只需要日志。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ApplyResult {
    /// 剪贴板面板的键位全部注册成功（空列表算成功）。
    pub clipboard_ok: bool,
    /// 主窗口的键位全部注册成功（空列表 / 总开关关闭算成功）。
    pub main_window_ok: bool,
    /// 快捷启动的键位全部注册成功（空列表 / 总开关关闭算成功）。
    pub launcher_ok: bool,
}

/// 按两份当前配置重新注册全部快捷键。
///
/// 失败**不致命**：`Ctrl+Shift+V` 常被输入法 / 其它工具占用，注册失败时用户至少
/// 还能从托盘或设置里换一个键，不能因为注册不上就让启动失败。
///
/// ## T-308：优先走低级键盘钩子，失败才回退 `RegisterHotKey`
///
/// `Alt+Space` 是系统菜单的硬编码快捷键，`RegisterHotKey` 的判定在消息投递之后，
/// 抢不过 `DefWindowProc` —— 而且它还会**返回成功**，界面显示「已注册」而按下去
/// 没反应。钩子（`shortcut_hook`）在按键进消息队列之前就吞掉，才真正赢。
///
/// 回退路径保留：安全软件可能拦 `SetWindowsHookExW`。那种情况下 `Ctrl+Shift+V`
/// 这类不冲突的键位仍应可用，只有 `Alt+Space` 会失效 —— 比整组全废好。
pub fn apply(app: &AppHandle) -> ApplyResult {
    let Some(state) = app.try_state::<AppState>() else {
        // 理论上不会发生（setup 里 AppState 先 manage 再调用）。真发生了就返回
        // 全 false —— 报 true 会让设置面板显示「已注册」，而实际是没注册过。
        crate::log::log_from("shortcut", "AppState 未就绪，快捷键未注册");
        return ApplyResult {
            clipboard_ok: false,
            main_window_ok: false,
            launcher_ok: false,
        };
    };

    let clipboard = state.clipboard.config();
    let clipboard_list = if clipboard.enabled {
        clipboard.accelerators.clone()
    } else {
        Vec::new()
    };

    let main_window = state.main_window.config();
    let main_list = if main_window.enabled {
        main_window.accelerators.clone()
    } else {
        Vec::new()
    };

    // T-175：快捷启动。默认 `Alt+Space`（有默认值，与主窗口相反 ——
    // 启动器没键位等于没功能，见 `launcher/config.rs` 模块头）。
    let launcher = state.launcher.config();
    let launcher_list = if launcher.enabled {
        launcher.accelerators.clone()
    } else {
        Vec::new()
    };

    if hook_ready(app) {
        return apply_via_hook(app, &clipboard_list, &main_list, &launcher_list);
    }

    apply_via_plugin(app, &clipboard_list, &main_list, &launcher_list)
}

/// 钩子是否已装上；没装就装一次。
///
/// 进程内只能装一个 `WH_KEYBOARD_LL` 钩子（每装一个就多一层回调），所以这里做成
/// **惰性单例**：第一次 `apply()` 时装，之后只查标志。
///
/// 动作从钩子线程投回来后，用 `run_on_main_thread` 回到主线程执行 —— 回调里
/// 直接调 Tauri 会阻塞全系统按键输入（见 `shortcut_hook` 模块头）。
fn hook_ready(app: &AppHandle) -> bool {
    use std::sync::OnceLock;

    static INSTALLED: OnceLock<bool> = OnceLock::new();

    *INSTALLED.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<&'static str>();
        if !crate::shortcut_hook::install(tx) {
            return false;
        }

        let handle = app.clone();
        // 专职收件线程：只做转发，不碰配置。
        std::thread::Builder::new()
            .name("shortcut-dispatch".into())
            .spawn(move || {
                for id in rx {
                    let handle = handle.clone();
                    let inner = handle.clone();
                    // 主线程执行动作。投递失败（窗口已销毁）就忽略。
                    let _ = handle.run_on_main_thread(move || dispatch(&inner, id));
                }
            })
            .ok();

        true
    })
}

/// 执行一个快捷键动作。**在主线程调用**。
fn dispatch(app: &AppHandle, id: &'static str) {
    match id {
        "clipboard" => {
            if let Err(error) = crate::clipboard_window::toggle(app) {
                crate::log::log_from("clipboard", &format!("切换剪贴板面板失败: {error}"));
            }
        }
        "main-window" => crate::tray::toggle_main_window(app),
        "launcher" => crate::launcher::toggle_from_shortcut(app),
        other => crate::log::log_from("shortcut", &format!("未知快捷键动作: {other}")),
    }
}

/// 钩子车道：把三组键位交给 `shortcut_hook`。
///
/// 钩子命中后只把 id 投回来，**动作必须在主线程执行** —— 钩子回调里不能碰 Tauri
/// （见 `shortcut_hook` 模块头最后一段）。
fn apply_via_hook(
    app: &AppHandle,
    clipboard_list: &[String],
    main_list: &[String],
    launcher_list: &[String],
) -> ApplyResult {
    let mut specs = Vec::new();
    let mut clipboard_ok = true;
    let mut main_window_ok = true;
    let mut launcher_ok = true;

    // 解析失败要分别记账：某个键写错了不该拖累别的组。
    let mut collect = |list: &[String], tag: &str, id: &'static str, ok: &mut bool| {
        for raw in list {
            match crate::shortcut_hook::parse(id, raw) {
                Some(spec) => specs.push(spec),
                None => {
                    crate::log::log_from(tag, &format!("快捷键 `{raw}` 解析失败，已跳过"));
                    *ok = false;
                }
            }
        }
    };
    collect(clipboard_list, "clipboard", "clipboard", &mut clipboard_ok);
    collect(main_list, "main-window", "main-window", &mut main_window_ok);
    collect(launcher_list, "launcher", "launcher", &mut launcher_ok);

    if !crate::shortcut_hook::set_hotkeys(specs) {
        // 理论上不会发生：`hook_ready` 已确认装上了。真发生了当回退处理。
        crate::log::log_from("shortcut", "钩子键位表更新失败，回退到 RegisterHotKey");
        return apply_via_plugin(app, clipboard_list, main_list, launcher_list);
    }

    // 钩子不存在「某键被别的程序占用」的概念 —— 除非安全软件拦了钩子本身，
    // 否则注册就是成功。这里如实返回：只有解析失败才算失败。
    ApplyResult {
        clipboard_ok,
        main_window_ok,
        launcher_ok,
    }
}

/// 插件车道（回退路径）：原来的 `RegisterHotKey` 实现，行为不变。
fn apply_via_plugin(
    app: &AppHandle,
    clipboard_list: &[String],
    main_list: &[String],
    launcher_list: &[String],
) -> ApplyResult {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    // 全清一次。两个模块共用这一条，见模块头。
    let _ = app.global_shortcut().unregister_all();

    let clipboard_ok = register_toggle(
        app,
        clipboard_list,
        "clipboard",
        |app| {
            if let Err(error) = crate::clipboard_window::toggle(app) {
                crate::log::log_from("clipboard", &format!("切换剪贴板面板失败: {error}"));
            }
        },
    );

    let main_window_ok = register_toggle(app, main_list, "main-window", |app| {
        crate::tray::toggle_main_window(app);
    });

    let launcher_ok = register_toggle(app, launcher_list, "launcher", |app| {
        crate::launcher::toggle_from_shortcut(app);
    });

    ApplyResult {
        clipboard_ok,
        main_window_ok,
        launcher_ok,
    }
}

/// T-330：设置页录入快捷键 —— 让壳侧钩子进入捕获模式。
///
/// 为什么非得走壳：`Alt+Space` 在进系统消息队列之前就被 `DefWindowProc`
/// 解释成 `SC_KEYMENU`（弹窗口菜单），WebView2 页面根本收不到这次 keydown。
/// 渲染层再怎么写 `onKeyDown` 都等不到它 —— 实测就是系统菜单弹出来、
/// 输入框一动不动。只有最底层的 `WH_KEYBOARD_LL` 看得见它。
///
/// 捕获到第一个完整组合后，钩子自动退出捕获模式（不会一直吞键），
/// 结果以 `shortcut:captured` 事件推回渲染层。
#[tauri::command]
pub async fn shortcut_capture_start(app: AppHandle) -> Result<bool, String> {
    let (tx, rx) = std::sync::mpsc::channel::<(String, bool)>();

    if !crate::shortcut_hook::start_capture(tx) {
        return Ok(false);
    }

    let handle = app.clone();
    // 钩子回调在钩子线程，emit 也必须在主线程（同 `hook_ready` 的理由）。
    std::thread::Builder::new()
        .name("shortcut-capture".into())
        .spawn(move || {
            if let Ok((accelerator, is_cancel)) = rx.recv() {
                // 落一行日志：录制结果只显在设置页那一行里，关掉页面就什么都不剩。
                // T-338 连着两次「只录到 Space」都只能靠老大口述现象，这次先把事实存下来。
                crate::log::log_from(
                    "shortcut",
                    &format!("捕获结果：{accelerator}（cancel={is_cancel}）"),
                );
                let inner = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    crate::events::emit_to_renderer(
                        &inner,
                        "shortcut:captured",
                        serde_json::json!({
                            "accelerator": accelerator,
                            "cancel": is_cancel,
                        }),
                    );
                });
            }
        })
        .ok();

    Ok(true)
}

/// T-330：退出捕获模式（用户点取消、或录制组件卸载）。
#[tauri::command]
pub fn shortcut_capture_stop() {
    crate::shortcut_hook::stop_capture();
}

/// 注册一组「按下即切换」的键位。返回是否全部成功。
///
/// `F` 要求 `Clone` 而不是取引用：`on_shortcut` 的回调必须是 `'static`，
/// 而 `&F` 的生命周期只到本函数返回。每个键位克隆一份闭包是最省事的写法
/// （闭包本身只捕获一个 `&'static str` 之类的轻量值）。
fn register_toggle<F>(app: &AppHandle, accelerators: &[String], tag: &str, action: F) -> bool
where
    F: Fn(&AppHandle) + Send + Sync + Clone + 'static,
{
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    if accelerators.is_empty() {
        // 没有要注册的，不算失败 —— 「一个都不绑」是合法配置。
        return true;
    }

    let manager = app.global_shortcut();
    let mut all_ok = true;
    for raw in accelerators {
        let Ok(shortcut) = raw.parse::<Shortcut>() else {
            crate::log::log_from(tag, &format!("快捷键 `{raw}` 解析失败，已跳过"));
            all_ok = false;
            continue;
        };
        let action = action.clone();
        let result = manager.on_shortcut(shortcut, move |app, _shortcut, event| {
            // 只认按下。不判的话按住不放会反复触发，面板一开一关地闪。
            if event.state() != ShortcutState::Pressed {
                return;
            }
            action(app);
        });
        if let Err(error) = result {
            crate::log::log_from(
                tag,
                &format!("快捷键 `{raw}` 注册失败（可能被别的程序占用）: {error}"),
            );
            all_ok = false;
        }
    }
    all_ok
}
