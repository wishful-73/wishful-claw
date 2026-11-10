// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。枚举（`displays`）、抓屏（`grab` / `grab_window`）、落盘（`persist_png`）、对外入口（`screen_with_dir` / `window_self`）四段。
// 拆分方向：`desktop/capture/enumerate.rs`、`desktop/capture/grab.rs`、`desktop/capture/persist.rs`，本文件只留能力入口。
// 未拆原因：`unsafe` 的 Win32 句柄生命周期跨枚举与抓屏，搬动要先明确谁负责释放。
//! 截屏与屏幕枚举（GDI）。
//!
//! ## 两条截图路线的分工
//!
//! | 入口 | 截什么 | 用在哪 |
//! | --- | --- | --- |
//! | [`screen`] | 桌面（默认主屏，给了 `windowRect` 就裁那块） | `DesktopScreenshot` 工具 |
//! | [`window_self`] | 本应用窗口的内容区 | `AppWindowCapture`，配合相对坐标点自家按钮 |
//!
//! 前者必须**看到桌面上其它窗口**，后者**只看自己** —— 这是 Electron 侧把它们拆成
//! `desktop-screenshot.ts` / `window-capture-handler.ts` 的原因，这里照拆。
//!
//! ## 为什么用 `BitBlt` 而不是 WebView2 的 `CapturePreview`
//!
//! `CapturePreview` 只能拍自家的 WebView，拍不了桌面；而桌面全屏截图是 `DesktopScreenshot`
//! 的主用途。`BitBlt` 一条路同时覆盖两种情形，少一套 COM 流 + 异步回执的机械。

use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde_json::{json, Value as JsonValue};
use sha2::Digest as _;
use tauri::{AppHandle, Manager};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, ClientToScreen, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject,
    EnumDisplayMonitors, GetDC, GetDIBits, GetMonitorInfoW, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HDC, HGDIOBJ,
    HMONITOR, MONITORINFO, SRCCOPY,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::GetClientRect;

use super::{
    describe_bounds, intersect, is_point_inside, set_last_frame, union, Frame, Rect,
};

/// `MONITORINFO::dwFlags` 里的主屏位。windows-rs 没给这个常量，自己写。
const MONITORINFOF_PRIMARY_FLAG: u32 = 1;

/// `PrintWindow` 的 `PW_RENDERFULLCONTENT`。
///
/// windows-rs 只导出了 `PW_CLIENTONLY`，而我们要的正是**完整内容**（含
/// DirectComposition 合成的 WebView2 画面）。数值来自 `winuser.h`：
/// `#define PW_RENDERFULLCONTENT 0x00000002`。
const PW_RENDERFULLCONTENT: u32 = 2;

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
fn primary_rect() -> Option<Rect> {
    let all = displays();
    all.iter()
        .find(|d| d.primary)
        .or_else(|| all.first())
        .map(Display::rect)
}

/// 把屏幕上一块矩形抓成 RGBA 位图。
///
/// `CAPTUREBLT` 不能省：漏掉它，带分层/合成表面的窗口（DWM 之后几乎是全部）
/// 会截成一片黑。
fn grab(rect: Rect) -> Result<image::RgbaImage, String> {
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
unsafe fn grab_window(hwnd: HWND, width: i32, height: i32) -> Option<image::RgbaImage> {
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
pub(super) fn is_blank(image: &image::RgbaImage) -> bool {
    image.as_raw().chunks_exact(4).step_by(97).all(|p| {
        p[0] == 0 && p[1] == 0 && p[2] == 0
    })
}

fn encode_png(image: &image::RgbaImage) -> Result<Vec<u8>, String> {
    use image::ImageEncoder as _;
    let mut out = Vec::new();
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|e| format!("PNG 编码失败: {e}"))?;
    Ok(out)
}

/// 截图落盘目录：`{dataRoot}/screenshots/{yyyy-MM}`（对齐 `screenshot-dir.ts`）。
fn screenshot_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("screenshots").join(local_year_month())
}

/// 本地时间的 `yyyy-MM`。用 UTC 会把月初/月末的截图分到错误的月份。
pub(super) fn local_year_month() -> String {
    let time = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:04}-{:02}", time.wYear, time.wMonth)
}

/// 按内容哈希取名：同一帧重复捕获落同一个文件，不涨盘。
pub(super) fn content_file_name(png: &[u8]) -> String {
    let digest = sha2::Sha256::digest(png);
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("{hex}.png")
}

/// 落盘。失败不是致命错误 —— base64 还在报文里，模型照样看得见图，
/// 只是历史消息里回读不到文件。返回值换成 `None` 而不是 `Err`。
fn persist_png(
    data_dir: &Path,
    png: &[u8],
    target_path: &str,
    base_dir: &str,
) -> Option<String> {
    match crate::image::persist_image_bytes(
        png,
        "image/png",
        target_path,
        base_dir,
        &screenshot_dir(data_dir),
        &content_file_name(png),
    ) {
        Ok(path) => Some(path.to_string_lossy().to_string()),
        Err(error) => {
            crate::worker::log_line(&format!("截图落盘失败: {error}"));
            None
        }
    }
}

fn get_str(args: &JsonValue, key: &str) -> String {
    args.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn get_bool(args: &JsonValue, key: &str) -> bool {
    args.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

/// `desktop:screenshot:capture`。
pub fn screen(app: &AppHandle, args: &JsonValue) -> JsonValue {
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        return json!({ "success": false, "error": "壳尚未就绪：AppState 未初始化。" });
    };
    screen_with_dir(&state.data_dir, args)
}

/// 截图主体，只依赖「往哪个数据目录落盘」。
///
/// 与 [`screen`] 拆开的唯一理由是**可测**：`AppHandle` 没法在单测里造出来，而
/// `BitBlt` / `GetDIBits` / PNG 编码 / 落盘这一串恰恰是最该被真跑一遍的部分。
/// 判据见 `desktop::tests::screenshot_round_trip_writes_a_real_png`。
pub(super) fn screen_with_dir(data_dir: &Path, args: &JsonValue) -> JsonValue {
    let all = displays();
    if all.is_empty() {
        return json!({ "success": false, "error": "No screen sources found." });
    }
    let primary = primary_rect().unwrap_or_else(|| all[0].rect());
    let primary_scale = all
        .iter()
        .find(|d| d.primary)
        .map(|d| d.scale_factor)
        .unwrap_or(1.0);

    // 截哪块：给了 `windowRect` 就裁那块（可以和桌面任何一块屏相交），否则整块主屏。
    let requested = args.get("windowRect").and_then(Rect::from_json);
    let window_title = get_str(args, "windowTitle");
    let region = match requested {
        None => primary,
        Some(requested) => {
            // 有意的放宽：与**桌面并集**求交，副屏上的窗口也能截，不像 Electron 那样
            // 只能主屏。空集才报错。
            let desktop = desktop_bounds().unwrap_or(primary);
            match intersect(requested, desktop) {
                Some(visible) => visible,
                None => {
                    return json!({
                        "success": false,
                        "error": format!(
                            "Window \"{window_title}\" is outside the desktop ({} vs window ({} , {}) {}x{}).",
                            describe_bounds(desktop),
                            requested.x.round() as i64,
                            requested.y.round() as i64,
                            requested.width.round() as i64,
                            requested.height.round() as i64,
                        ),
                    })
                }
            }
        }
    };

    let mut image = match grab(region) {
        Ok(image) => image,
        Err(error) => return json!({ "success": false, "error": error }),
    };

    let mut grid_applied = false;
    if get_bool(args, "grid") {
        // 先取尺寸再借可变切片：`paint` 要 `&mut`，而同一条表达式里再读 `image` 的
        // 宽高会撞借用检查器。
        let (paint_width, paint_height) = (image.width() as i32, image.height() as i32);
        super::grid::paint(image.as_mut(), paint_width, paint_height);
        grid_applied = true;
    }

    let png = match encode_png(&image) {
        Ok(png) => png,
        Err(error) => return json!({ "success": false, "error": error }),
    };

    let file_path = persist_png(data_dir, &png, &get_str(args, "targetPath"), &get_str(args, "baseDir"));

    // 相对坐标的参照系：这块图在物理像素坐标系里的位置与尺寸。`BitBlt` 出来的
    // 就是物理像素，`imageScale` 恒为 1。
    set_last_frame(Frame::from_capture(region));

    json!({
        "success": true,
        "data": base64::engine::general_purpose::STANDARD.encode(&png),
        "filePath": file_path,
        "width": image.width(),
        "height": image.height(),
        "originX": region.x,
        "originY": region.y,
        "scaleFactor": primary_scale,
        "displayCount": all.len(),
        "imageScale": 1.0,
        "gridApplied": grid_applied,
        "windowTitle": if window_title.is_empty() { JsonValue::Null } else { JsonValue::String(window_title) },
        "windowRect": requested.map(|r| json!({
            "x": r.x, "y": r.y, "width": r.width, "height": r.height,
        })),
        "displays": all.iter().map(|d| json!({
            "id": (d.x as i64) * 100_000 + (d.y as i64),
            "primary": d.primary,
            "x": d.x,
            "y": d.y,
            "width": d.width,
            "height": d.height,
            "scaleFactor": d.scale_factor,
        })).collect::<Vec<_>>(),
        "mediaType": "image/png",
    })
}

/// `window:capture-self` —— 只拍本应用窗口，含内容区在屏幕上的 DIP 位置。
pub fn window_self(app: &AppHandle, args: &JsonValue) -> JsonValue {
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        return json!({ "success": false, "error": "壳尚未就绪：AppState 未初始化。" });
    };
    let data_dir = state.data_dir.clone();

    let Some(window) = app.get_webview_window("main") else {
        return json!({ "success": false, "error": "Main window is not available." });
    };
    if window.is_minimized().unwrap_or(false) {
        return json!({
            "success": false,
            "error": "Main window is minimized; restore it before capturing.",
        });
    }

    let hwnd = match window.hwnd() {
        Ok(hwnd) => HWND(hwnd.0),
        Err(error) => {
            return json!({ "success": false, "error": format!("拿不到窗口句柄: {error}") })
        }
    };

    // `delayMs`：给动画留收敛时间。上限照抄 Electron 的 5 秒 —— 再长就只是让人干等。
    let delay = args
        .get("delayMs")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
        .clamp(0.0, 5000.0);
    if delay >= 1.0 {
        std::thread::sleep(std::time::Duration::from_millis(delay as u64));
    }

    let (client_width, client_height, origin) = unsafe {
        let mut rect = RECT::default();
        if let Err(error) = GetClientRect(hwnd, &mut rect) {
            return json!({ "success": false, "error": format!("GetClientRect 失败: {error}") });
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0 || height <= 0 {
            return json!({
                "success": false,
                "error": "Main window has no drawable area (minimized or hidden).",
            });
        }
        let mut point = POINT { x: 0, y: 0 };
        let _ = ClientToScreen(hwnd, &mut point);
        (width, height, point)
    };

    // 先 `PrintWindow`（被遮挡也拍得到），拍不成或全黑再退回屏幕 DC 裁剪。
    let image = unsafe { grab_window(hwnd, client_width, client_height) }.or_else(|| {
        let region = Rect::new(
            origin.x as f64,
            origin.y as f64,
            client_width as f64,
            client_height as f64,
        );
        grab(region).ok()
    });

    let Some(image) = image else {
        return json!({ "success": false, "error": "Captured image is empty." });
    };

    let png = match encode_png(&image) {
        Ok(png) => png,
        Err(error) => return json!({ "success": false, "error": error }),
    };
    let file_path = persist_png(&data_dir, &png, &get_str(args, "targetPath"), &get_str(args, "baseDir"));

    let scale = unsafe { GetDpiForWindow(hwnd) };
    let scale_factor = if scale == 0 { 1.0 } else { scale as f64 / 96.0 };

    json!({
        "success": true,
        "data": base64::engine::general_purpose::STANDARD.encode(&png),
        "filePath": file_path,
        "width": image.width(),
        "height": image.height(),
        // 内容区在**屏幕**上的位置，单位 DIP（物理像素 ÷ 缩放）。模型据此把
        // 「图里的位置」换算成绝对坐标去点。
        "bounds": {
            "x": origin.x as f64 / scale_factor,
            "y": origin.y as f64 / scale_factor,
            "width": client_width as f64 / scale_factor,
            "height": client_height as f64 / scale_factor,
        },
        "scaleFactor": scale_factor,
    })
}

/// `desktop:query:elements` —— 自家窗口的元素树。
///
/// Electron 靠挂 CDP 拿 Accessibility 树；Tauri 侧要等价实现得走 WebView2 的 CDP 或
/// 在页面里跑一段 DOM 遍历再把结果发回来，两条都还没做。这里**明确报错并给出替代路径**，
/// 不返回空表 —— 空表会让模型以为「窗口里没有按钮」，比报错糟得多。
pub fn query_elements(_args: &JsonValue) -> JsonValue {
    json!({
        "success": false,
        "error": "Tauri 壳尚未实现 `desktop:query:elements`（自家窗口元素树）。\
                  请改用 AppWindowCapture 截图后用相对坐标定位；第三方应用一律走 DesktopListWindows + 相对坐标。",
    })
}

/// 供 `input` 用的边界校验。没枚举到屏幕时按「不校验」处理 —— 此时点击失败会由
/// `SendInput` 自己报错，比在这里撒一个假边界强。
pub fn inside_desktop(x: f64, y: f64) -> Result<(), String> {
    let Some(bounds) = desktop_bounds() else {
        return Ok(());
    };
    if is_point_inside(bounds, x, y) {
        return Ok(());
    }
    Err(format!(
        "Coordinate ({}, {}) is outside the desktop bounds {}.",
        x.round() as i64,
        y.round() as i64,
        describe_bounds(bounds)
    ))
}
