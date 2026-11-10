//! 屏幕枚举：`Display` / `displays()` / 桌面并集 / 主屏矩形。
//!
//! 拆自 `desktop/capture.rs`（T-239，超 500 行）。只碰 `EnumDisplayMonitors`，
//! 不抓像素 —— Win32 句柄在这一层就释放完，不跨到 `grab`。

use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};

use super::super::{union, Rect};

/// `MONITORINFO::dwFlags` 里的主屏位。windows-rs 没给这个常量，自己写。
const MONITORINFOF_PRIMARY_FLAG: u32 = 1;

/// 一块屏幕（物理像素坐标系）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Display {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub scale_factor: f64,
    pub primary: bool,
}

impl Display {
    pub fn rect(&self) -> Rect {
        Rect::new(
            self.x as f64,
            self.y as f64,
            self.width as f64,
            self.height as f64,
        )
    }
}

/// 枚举所有屏幕。失败（比如会话没有桌面）返回空表，由调用方决定报什么错。
pub fn displays() -> Vec<Display> {
    let mut out: Vec<Display> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(collect_monitor),
            LPARAM(&mut out as *mut Vec<Display> as isize),
        );
    }
    out
}

unsafe extern "system" fn collect_monitor(
    monitor: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    data: LPARAM,
) -> windows::core::BOOL {
    let out = unsafe { &mut *(data.0 as *mut Vec<Display>) };
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        let mut dpi_x = 96u32;
        let mut dpi_y = 96u32;
        let _ = unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) };
        let rc = info.rcMonitor;
        out.push(Display {
            x: rc.left,
            y: rc.top,
            width: rc.right - rc.left,
            height: rc.bottom - rc.top,
            // `MDT_EFFECTIVE_DPI` 返回的是有效 DPI（用户缩放已计入），96 是 100% 的基准。
            scale_factor: if dpi_x == 0 { 1.0 } else { dpi_x as f64 / 96.0 },
            primary: info.dwFlags & MONITORINFOF_PRIMARY_FLAG != 0,
        });
    }
    windows::core::BOOL(1)
}

/// 桌面物理像素并集 —— 校验与报错共用，保证「说的话」和「判的界」是同一套。
pub fn desktop_bounds() -> Option<Rect> {
    let rects: Vec<Rect> = displays().iter().map(Display::rect).collect();
    union(&rects)
}

/// 主屏矩形；`EnumDisplayMonitors` 里没有主屏标记时退回第一块。
pub(super) fn primary_rect() -> Option<Rect> {
    let all = displays();
    all.iter()
        .find(|d| d.primary)
        .or_else(|| all.first())
        .map(Display::rect)
}
