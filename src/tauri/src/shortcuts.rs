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
pub fn apply(app: &AppHandle) -> ApplyResult {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    let Some(state) = app.try_state::<AppState>() else {
        // 理论上不会发生（setup 里 AppState 先 manage 再调用）。真发生了就返回
        // 全 true —— 报 false 会让设置面板显示「注册失败」，而实际是没注册过。
        crate::log::log_from("shortcut", "AppState 未就绪，快捷键未注册");
        return ApplyResult {
            clipboard_ok: false,
            main_window_ok: false,
            launcher_ok: false,
        };
    };

    // 全清一次。两个模块共用这一条，见模块头。
    let _ = app.global_shortcut().unregister_all();

    let clipboard = state.clipboard.config();
    let clipboard_list = if clipboard.enabled {
        clipboard.accelerators.clone()
    } else {
        Vec::new()
    };
    let clipboard_ok = register_toggle(
        app,
        &clipboard_list,
        "clipboard",
        |app| {
            if let Err(error) = crate::clipboard_window::toggle(app) {
                crate::log::log_from("clipboard", &format!("切换剪贴板面板失败: {error}"));
            }
        },
    );

    let main_window = state.main_window.config();
    let main_list = if main_window.enabled {
        main_window.accelerators.clone()
    } else {
        Vec::new()
    };
    let main_window_ok = register_toggle(app, &main_list, "main-window", |app| {
        crate::tray::toggle_main_window(app);
    });

    // T-175：快捷启动。默认 `Alt+Space`（有默认值，与主窗口相反 ——
    // 启动器没键位等于没功能，见 `launcher/config.rs` 模块头）。
    let launcher = state.launcher.config();
    let launcher_list = if launcher.enabled {
        launcher.accelerators.clone()
    } else {
        Vec::new()
    };
    let launcher_ok = register_toggle(app, &launcher_list, "launcher", |app| {
        crate::launcher::toggle_from_shortcut(app);
    });

    ApplyResult {
        clipboard_ok,
        main_window_ok,
        launcher_ok,
    }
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
