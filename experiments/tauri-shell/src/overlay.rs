//! Windows 侧的最薄原生胶水：给浮层窗口挂 owner、强制 Z 序。
//! 只做 Tauri/Wry 公开 API 做不到的两件事，不 vendor、不 patch。

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowLongPtrW, SetWindowPos, GWLP_HWNDPARENT, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_SHOWWINDOW,
};

fn hwnd_from(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

/// 把浮层窗口的 owner 设为应用主窗口：浮层跟随主窗口 Z 序，不会盖住别的应用。
pub fn set_owner(overlay: isize, owner: isize) {
    unsafe {
        SetWindowLongPtrW(hwnd_from(overlay), GWLP_HWNDPARENT, owner);
    }
}

/// 需要绝对置顶时（例如全屏截图/录屏场景）。
pub fn force_topmost(overlay: isize) {
    unsafe {
        let _ = SetWindowPos(
            hwnd_from(overlay),
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}
