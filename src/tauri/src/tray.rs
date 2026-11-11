//! 托盘（T-054，2026-11-05）。
//!
//! 对齐 Electron 侧行为（`src/main/index.ts` 的 `createTray`）：
//!
//! - 托盘常驻，左键单击 = 显示/隐藏主窗口（Electron 是 `showMainWindow()`，
//!   这里用同语义的 toggle——与托盘菜单「显示/隐藏主窗口」一致）；
//! - 主窗口关闭（点 X）**不退出**，只隐藏 —— 退出只能走托盘菜单「退出」；
//! - 菜单：显示/隐藏主窗口、退出（Electron 还有「更新详情」，壳侧 update:*
//!   是占位状态机（T-016），没有可展示的详情，先不放，等 update 通道补齐再加）。
//!
//! 图标：直接嵌 `icons/icon.ico`（与 `tauri.conf.json` bundle 同源），不额外引用
//! 资源路径 —— dev 与打包行为一致，不存在「打包后图标丢失」这类问题。

use crate::log;
use tauri::{
    AppHandle, Manager, Runtime,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};

/// 托盘图标字节。编译期嵌入，运行时零 IO。
const ICON_BYTES: &[u8] = include_bytes!("../icons/icon.ico");

/// 在 builder 阶段创建托盘并返回句柄。
///
/// 单击行为：窗口可见 → 隐藏；不可见（含最小化到托盘）→ 显示并前置。
/// 失败只记日志不致命 —— 托盘缺失时点 X 仍会隐藏窗口（`install_close_guard`），
/// 如果连「退出」也丢了应用就再也关不掉了，所以菜单创建失败才 panic。
///
/// `is_dev`：托盘 tooltip 按运行模式带「(开发版)」后缀（T-054 追加），
/// 正式版与实验壳同时在托盘里时一眼可辨。
pub fn create(app: &tauri::App, is_dev: bool) -> Result<(), Box<dyn std::error::Error>> {
    let icon = tauri::image::Image::from_bytes(ICON_BYTES)?;

    let toggle = MenuItem::with_id(app, "toggle", "显示/隐藏主窗口", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&toggle, &quit])?;

    let _tray = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip(crate::brand::display_name(is_dev))
        .menu(&menu)
        // Windows 托盘左键默认弹菜单；改成与 Electron 一致的单击显示/隐藏，
        // 菜单交给右键。
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "toggle" => toggle_main_window(app),
            "quit" => {
                log::log_line("托盘「退出」：应用退出");
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click { button: tauri::tray::MouseButton::Left, button_state: tauri::tray::MouseButtonState::Up, .. } = event {
                toggle_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    log::log_line("托盘句柄已建立");
    Ok(())
}

/// 托盘单击的判定结果。
///
/// T-081：抽成纯函数是为了**可测**。这个判据以前内联在 `toggle_main_window` 里，
/// 只能靠「手动点托盘看着像不像」来验 —— 而它恰恰有一个看不错、只有最小化时
/// 才暴露的错判（见 `decide_toggle` 注释）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayToggle {
    /// 窗口正显示着（可见且未最小化）⇒ 藏进托盘。
    Hide,
    /// 其余一切情况 ⇒ 显示并前置。
    Restore,
}

/// 托盘单击该做什么。
///
/// **判据的关键在 `minimized`，不在 `visible`。**
///
/// Windows 上窗口最小化后 `IsWindowVisible` 仍返回 **true**（窗口没被隐藏，只是
/// 缩成了任务栏按钮）。所以「visible ⇒ hide」的写法在最小化时会去 `hide()` 一个
/// 已经看不见的窗口 —— 用户点托盘图标，屏幕毫无变化，窗口反而彻底消失了。
///
/// 实测（2026-11-05，PID 6528，Tauri 2.12.5）：
///
/// | 状态 | IsWindowVisible | IsIconic |
/// |---|---|---|
/// | 正常 | false（隐藏中）| false |
/// | 最小化 | **true** | true |
/// | 恢复 | true | false |
///
/// 所以只有「可见 **且** 未最小化」才该 Hide，其余一律 Restore。
pub fn decide_toggle(visible: bool, minimized: bool) -> TrayToggle {
    if visible && !minimized {
        TrayToggle::Hide
    } else {
        TrayToggle::Restore
    }
}

/// 显示/隐藏切换：与 Electron `toggleMainWindow()` 同语义。
///
/// 恢复时用 `unminimize + set_focus`：仅 `show` 不抢焦点，用户会以为点了没反应。
///
/// T-177：提升为 `pub` —— 主窗口全局快捷键（`shortcuts.rs`）要复用这同一个判定，
/// 不许另写一套。托盘单击、托盘菜单、快捷键三个入口共用它，行为才不会分叉。
///
/// ## 为什么是 `get_window` 不是 `get_webview_window`（T-274-A）
///
/// `get_webview_window("main")` 多一层判断：`is_webview_window()` 要求
/// **这个 window 下的所有 webview 的 label 都等于 window 的 label**
/// （`tauri/src/window/mod.rs:1257`）。而 `pane/create.rs:146` 用 `add_child`
/// 往主窗口里塞了 `label = pane-wv-N` 的子 webview，
/// 于是 `all()` 恒为 false，主窗口就**不再「算」webview window**。
///
/// 症状：**只要开过一次内置浏览器，点托盘图标就再也没反应了** ——
/// 这里只 `log::log_line` 就 return，用户看到的是一颗死了的托盘图标。
/// 这正是 T-056 / T-057 反复报「点托盘没反应」的病灶。
///
/// 本函数只用到 `is_minimized` / `is_visible` / `hide` / `show` / `unminimize` /
/// `set_focus`，全是 `Window` 的方法，根本不需要 webview ⇒ 用 `get_window` 绕开那层判断。
pub fn toggle_main_window<R: Runtime>(app: &AppHandle<R>) {
    match app.get_window("main") {
        Some(window) => {
            // 取不到就按「未可见」处理 —— 宁可多恢复一次，也不要误把一个
            // 正在用的窗口藏掉。
            let minimized = window.is_minimized().unwrap_or(false);
            let visible = window.is_visible().unwrap_or(false);
            match decide_toggle(visible, minimized) {
                TrayToggle::Hide => {
                    let _ = window.hide();
                }
                TrayToggle::Restore => {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        }
        None => log::log_line("托盘 toggle：主窗口不存在"),
    }
}

/// 关闭拦截：点 X 隐藏到托盘而不是退出（对齐 Electron `close` 事件的 preventDefault）。
///
/// 挂在 setup 的窗口事件循环里调用一次即可。
pub fn install_close_guard<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    let w = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            // prevent_close + hide：窗口「关掉」实际是藏进托盘，退出走托盘菜单。
            api.prevent_close();
            let _ = w.hide();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 正常显示中（可见、未最小化）⇒ 藏起来。这是唯一该 Hide 的组合。
    #[test]
    fn visible_and_restored_hides() {
        assert_eq!(decide_toggle(true, false), TrayToggle::Hide);
    }

    /// **最小化时必须恢复，不能隐藏。**
    ///
    /// 这是 T-081 的核心判据。Windows 上最小化窗口 `IsWindowVisible` 仍为 true，
    /// 所以只按 visible 判就会去 hide 一个已经看不见的窗口 —— 用户点托盘毫无反应。
    /// 把这条写死，以后谁改回「只看 visible」立刻红。
    #[test]
    fn minimized_restores_even_though_visible() {
        assert_eq!(decide_toggle(true, true), TrayToggle::Restore);
    }

    /// 已隐藏（点过 X 藏进托盘）⇒ 恢复。
    #[test]
    fn hidden_restores() {
        assert_eq!(decide_toggle(false, false), TrayToggle::Restore);
    }

    /// 隐藏且最小化（先最小化再藏）⇒ 也要恢复，不能因为 minimized 就退化成隐藏。
    #[test]
    fn hidden_and_minimized_restores() {
        assert_eq!(decide_toggle(false, true), TrayToggle::Restore);
    }

    /// 四种组合全覆盖，且只有一种 Hide —— 防止以后新增状态时漏判。
    #[test]
    fn only_one_combination_hides() {
        let all = [
            decide_toggle(true, false),
            decide_toggle(true, true),
            decide_toggle(false, false),
            decide_toggle(false, true),
        ];
        assert_eq!(all.iter().filter(|d| **d == TrayToggle::Hide).count(), 1);
    }
}
