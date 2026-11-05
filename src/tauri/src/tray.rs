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

/// 显示/隐藏切换：与 Electron `toggleMainWindow()` 同语义。
///
/// 用 `unminimize + set_focus` 保证从托盘唤回时窗口一定前置
/// （仅 `show` 不抢焦点，用户会以为点了没反应）。
fn toggle_main_window<R: Runtime>(app: &AppHandle<R>) {
    match app.get_webview_window("main") {
        Some(window) => {
            let visible = window.is_visible().unwrap_or(false);
            if visible {
                let _ = window.hide();
            } else {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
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
