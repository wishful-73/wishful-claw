//! 抓像素：整块屏幕（`BitBlt`）与单个窗口（`PrintWindow`）。
//!
//! 拆自 `desktop/capture.rs`（T-239）。两条路线结构相同（建内存 DC → 取 DIB →
//! BGRA 转 RGBA），句柄各自开各自关，不往外传。

use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS,
    HDC, HGDIOBJ, SRCCOPY,
};

use super::super::Rect;

/// `PrintWindow` 的 `PW_RENDERFULLCONTENT`。
///
/// windows-rs 只导出了 `PW_CLIENTONLY`，而我们要的正是**完整内容**（含
/// DirectComposition 合成的 WebView2 画面）。数值来自 `winuser.h`：
/// `#define PW_RENDERFULLCONTENT 0x00000002`。
const PW_RENDERFULLCONTENT: u32 = 2;

/// 把屏幕上一块矩形抓成 RGBA 位图。
///
/// `CAPTUREBLT` 不能省：漏掉它，带分层/合成表面的窗口（DWM 之后几乎是全部）
/// 会截成一片黑。
pub(super) fn grab(rect: Rect) -> Result<image::RgbaImage, String> {
    let (x, y, width, height) = rect.rounded();
    if width <= 0 || height <= 0 {
        return Err(format!("截图矩形没有像素：{width}x{height}"));
    }

    unsafe {
        let screen: HDC = GetDC(None);
        if screen.0.is_null() {
            return Err("拿不到屏幕 DC（会话可能没有桌面）。".to_string());
        }
        let mem = CreateCompatibleDC(Some(screen));
        if mem.0.is_null() {
            ReleaseDC(None, screen);
            return Err("CreateCompatibleDC 失败。".to_string());
        }
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        if bitmap.0.is_null() {
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            return Err("CreateCompatibleBitmap 失败（尺寸可能超出显存）。".to_string());
        }

        // `SelectObject` 返回旧对象，必须换回去再删 —— 位图被选中时删不掉。
        let previous = SelectObject(mem, HGDIOBJ(bitmap.0));

        let blit = BitBlt(mem, 0, 0, width, height, Some(screen), x, y, SRCCOPY | CAPTUREBLT);

        let mut info = BITMAPINFO::default();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // 负高度 = 自上而下存行，省一次垂直翻转。
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };

        let mut buffer = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = GetDIBits(
            mem,
            bitmap,
            0,
            height as u32,
            Some(buffer.as_mut_ptr() as *mut _),
            &mut info,
            DIB_RGB_COLORS,
        );

        SelectObject(mem, previous);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);

        if blit.is_err() {
            return Err("BitBlt 失败（桌面可能被锁屏或处在安全桌面）。".to_string());
        }
        if lines <= 0 {
            return Err("GetDIBits 没取到像素。".to_string());
        }

        // `GetDIBits` 给的是 BGRA；`image` 要 RGBA。alpha 一律写满 ——
        // 屏幕像素本身不透明，保留 GDI 留下的 0 会让 PNG 全透明。
        for pixel in buffer.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            pixel[3] = 255;
        }

        image::RgbaImage::from_raw(width as u32, height as u32, buffer)
            .ok_or_else(|| "位图尺寸与缓冲区不符。".to_string())
    }
}

/// 把窗口内容画进一块 `width × height` 的位图（`PrintWindow`，被遮挡也拍得到）。
///
/// 返回 `None` 表示没拍成或拍成全黑 —— 调用方据此退回屏幕 DC 裁剪。
pub(super) unsafe fn grab_window(hwnd: HWND, width: i32, height: i32) -> Option<image::RgbaImage> {
    if width <= 0 || height <= 0 {
        return None;
    }
    // `PrintWindow` 在 windows-rs 里被塞进 `Win32_Storage_Xps`，为一个布尔调用把整个
    // Xps 绑定模块拉进编译不值 —— 与 `main.rs` 里 `SetWindowSubclass` 同样处理。
    #[link(name = "user32")]
    unsafe extern "system" {
        fn PrintWindow(hwnd: HWND, hdcblt: HDC, nflags: u32) -> windows::core::BOOL;
    }

    unsafe {
        let screen = GetDC(None);
        if screen.0.is_null() {
            return None;
        }
        let mem = CreateCompatibleDC(Some(screen));
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        if mem.0.is_null() || bitmap.0.is_null() {
            if !mem.0.is_null() {
                let _ = DeleteDC(mem);
            }
            ReleaseDC(None, screen);
            return None;
        }
        let previous = SelectObject(mem, HGDIOBJ(bitmap.0));

        let printed = PrintWindow(hwnd, mem, PW_RENDERFULLCONTENT).as_bool();

        let mut info = BITMAPINFO::default();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let mut buffer = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = GetDIBits(
            mem,
            bitmap,
            0,
            height as u32,
            Some(buffer.as_mut_ptr() as *mut _),
            &mut info,
            DIB_RGB_COLORS,
        );

        SelectObject(mem, previous);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);

        if !printed || lines <= 0 {
            return None;
        }
        for pixel in buffer.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            pixel[3] = 255;
        }
        let image = image::RgbaImage::from_raw(width as u32, height as u32, buffer)?;
        // 全黑 ⇒ 这张图是废的，别交给模型当「窗口长这样」。
        if is_blank(&image) {
            return None;
        }
        Some(image)
    }
}

/// 采样判断整张图是否全黑。逐个像素扫 4K 图要几十毫秒，跳着采足够。
pub fn is_blank(image: &image::RgbaImage) -> bool {
    image.as_raw().chunks_exact(4).step_by(97).all(|p| {
        p[0] == 0 && p[1] == 0 && p[2] == 0
    })
}
