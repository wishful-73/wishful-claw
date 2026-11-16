//! 浮层窗口的 DWM 轮廓处理（T-307）。
//!
//! ## 为什么需要这一层
//!
//! `decorations(false)` + `transparent(true)` 让的是**客户区像素**，不是
//! **窗口轮廓**。Windows 11 的 DWM 仍然会给顶层窗口：
//!
//! 1. 按 `DWMWCP_ROUND` 裁一圈**系统圆角**（半径随 DPI 变，逻辑值约 4–8px）；
//! 2. 画一圈 1px 的**边框色**（`DWMWA_BORDER_COLOR`，默认取系统主题）。
//!
//! 而前端用 `rounded-2xl`（16px）自己画圆角。两套圆角同时存在、半径各算各的
//! ⇒ 四个角上两条弧互相岔开。2026-11-12 的现场截图放大 4 倍后看得一清二楚：
//! 浅灰细线走小弧、白色面板走大弧。
//!
//! **CSS 再怎么调都追不平** —— 系统半径随 DPI 缩放，16px 是死的。
//! 所以只能反过来：把轮廓的所有权收回来，让 DWM 别插嘴。
//!
//! ## 两条属性必须一起设
//!
//! - `DWMWA_WINDOW_CORNER_PREFERENCE = DONOTROUND` 治「小半径弧」；
//! - `DWMWA_BORDER_COLOR = NONE` 治「灰线」。
//!
//! **只设前一条会留一圈灰线** —— 圆角没了，那条 1px 边框色还在。这是最容易
//! 只做一半的地方。
//!
//! ## 返回值一律忽略
//!
//! `DWMWA_WINDOW_CORNER_PREFERENCE` 是 Windows 11 才认的属性，Win10 上
//! `DwmSetWindowAttribute` 返回 `E_INVALIDARG`。**不许 unwrap、不许 `?`** ——
//! 硬解会让 Win10 用户直接打不开浮层窗口，比圆角难看严重得多。
//! Win10 本来也没有系统圆角，调不通正好是想要的效果。

/// 关掉窗口的系统圆角与系统边框色。失败静默忽略（见模块头）。
pub fn square_off(window: &tauri::WebviewWindow) {
    use windows::Win32::Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWA_BORDER_COLOR,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
    };

    // `hwnd()` 在非 Windows 上不存在，但这个 crate 的 Windows 依赖本来就只有
    // Windows target 才编（见 Cargo.toml 的 `[target.'cfg(windows)'.dependencies]`）。
    let Ok(raw) = window.hwnd() else {
        crate::log::log_from("overlay", "取窗口句柄失败，跳过 DWM 轮廓设置");
        return;
    };
    // 与 `desktop/capture.rs:190-191` 同样的取法：`raw.0` 已经是裸句柄。
    let hwnd = windows::Win32::Foundation::HWND(raw.0);

    // 圆角偏好：DONOTROUND = 直角，轮廓交还给我们（CSS）。
    let corner = DWMWCP_DONOTROUND;
    let corner_result = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner as *const _ as *const core::ffi::c_void,
            std::mem::size_of_val(&corner) as u32,
        )
    };

    // 边框色：`DWMWA_COLOR_NONE` = 不画边框。关了圆角这条灰线仍然存在，必须单独关。
    const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;
    let border_result = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &DWMWA_COLOR_NONE as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        )
    };

    // T-329：上面两条只改了「轮廓」的形状，**没改圆角外那四块小三角由谁填**。
    //
    // 现场：CSS `rounded-[16px]` 把四个角切掉，页面在截图里四角是干净的透明
    // （`html`/`body`/`#root` 的 `background` 实测都是 `rgba(0,0,0,0)`）。
    // 但真机上那四块显示为**灰白色**，说明颜色不是页面画的，
    // 是 DWM 在「非玻璃客户区」上刷的底色。
    //
    // `DwmExtendFrameIntoClientArea(-1)` 把整个客户区声明成玻璃区：
    // DWM 不再自己刷底色，页面 alpha=0 的像素就真的透到桌面。
    // 负边距 = 整窗，这是官方文档里「全窗口透明」的写法。
    let margins = windows::Win32::UI::Controls::MARGINS {
        cxLeftWidth: -1,
        cxRightWidth: -1,
        cyTopHeight: -1,
        cyBottomHeight: -1,
    };
    let extend_result = unsafe { DwmExtendFrameIntoClientArea(hwnd, &margins) };

    // 两个都失败通常是 Win10（不支持圆角偏好）。只记一条，不重复刷屏。
    if corner_result.is_err() && border_result.is_err() {
        crate::log::log_from(
            "overlay",
            "DWM 轮廓属性不受支持（多半是 Win10），窗口保持系统默认圆角",
        );
    }
    // T-329 单独记：这条失败了四角依旧会露底色，与上面那两条不是同一个失败模式。
    if extend_result.is_err() {
        crate::log::log_from(
            "overlay",
            "DwmExtendFrameIntoClientArea 失败，浮层四角可能仍显灰白底色",
        );
    }
}
