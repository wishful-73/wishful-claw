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

mod enumerate;
mod grab;
mod persist;
mod upload;

pub use enumerate::{desktop_bounds, displays};
use enumerate::primary_rect;
use grab::{grab, grab_window};
pub(crate) use persist::encode_png;
use persist::persist_png;
pub(crate) use upload::encode_for_upload;
#[cfg(test)]
pub use grab::is_blank;
#[cfg(test)]
pub use persist::{content_file_name, local_year_month};
#[cfg(test)]
pub(crate) use upload::{base64_len, MAX_UPLOAD_BASE64_BYTES};

use std::path::Path;

use base64::Engine as _;
use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, Manager};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::GetClientRect;

use super::{describe_bounds, intersect, is_point_inside, set_last_frame, Frame, Rect};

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

/// 把上传份拆成回执字段：`(data, mediaType, imageScale, uploadSkipped)`。
///
/// `None` 表示连「缩放 + q85」都顶不住预算 —— 此时不发图，只回文字 + 落盘路径，
/// 模型自己 `Read` 那个文件（`ToolCallProcessor` 对带 `filePath` 的图有预算豁免，但上游没有）。
fn upload_fields(upload: Option<upload::Upload>) -> (JsonValue, &'static str, f64, bool) {
    match upload {
        Some(upload) => (
            JsonValue::String(base64::engine::general_purpose::STANDARD.encode(&upload.bytes)),
            upload.media_type,
            upload.image_scale,
            false,
        ),
        None => (JsonValue::Null, "image/png", 1.0, true),
    }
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

    // T-537：落盘那份留全尺寸 PNG（可回读、可裁剪），**上传**这份按预算阶梯另编
    // —— 4K 屏的 PNG base64 有 6 MB，原样发过去上游直接 400。
    let upload = encode_for_upload(&image, &png);
    let file_path = persist_png(data_dir, &png, &get_str(args, "targetPath"), &get_str(args, "baseDir"));

    // 相对坐标的参照系：这块图在物理像素坐标系里的位置与尺寸。`BitBlt` 出来的
    // 就是物理像素，所以只有走到「缩放档」时 `imageScale` 才不是 1。
    set_last_frame(Frame::from_capture(region));

    let (data, media_type, image_scale, upload_skipped) = upload_fields(upload);

    json!({
        "success": true,
        "data": data,
        "filePath": file_path,
        "width": image.width(),
        "height": image.height(),
        "originX": region.x,
        "originY": region.y,
        "scaleFactor": primary_scale,
        "displayCount": all.len(),
        "imageScale": image_scale,
        "uploadSkipped": upload_skipped,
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
        "mediaType": media_type,
    })
}

/// `window:capture-self` —— 只拍本应用窗口，含内容区在屏幕上的 DIP 位置。
///
/// ## 为什么是 `get_window` 不是 `get_webview_window`（T-274-A）
///
/// 开过内置浏览器之后这条**恒报 `Main window is not available.`** ——
/// `pane/create.rs` 往主窗口塞了 label 不同的子 webview，触发了 Tauri
/// `is_webview_window()` 的 `all()` 判断（详见 `tray::toggle_main_window` 的注释）。
///
/// 这是本需求的取证起点：agent 用「截自己」看界面时，一开过浏览器就永远拿不到图，
/// 而错误文案说的是「窗口不存在」，把排查引向了完全错误的方向。
///
/// 下面只用 `is_minimized` / `hwnd` / `inner_position` 这类 `Window` 的方法 ⇒ 用 `get_window`。
pub fn window_self(app: &AppHandle, args: &JsonValue) -> JsonValue {
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        return json!({ "success": false, "error": "壳尚未就绪：AppState 未初始化。" });
    };
    let data_dir = state.data_dir.clone();

    let Some(window) = app.get_window("main") else {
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
    // T-537：同 `screen_with_dir` —— 落盘全尺寸，上传走预算阶梯。
    let upload = encode_for_upload(&image, &png);
    let file_path = persist_png(&data_dir, &png, &get_str(args, "targetPath"), &get_str(args, "baseDir"));

    let scale = unsafe { GetDpiForWindow(hwnd) };
    let scale_factor = if scale == 0 { 1.0 } else { scale as f64 / 96.0 };
    let (data, media_type, image_scale, upload_skipped) = upload_fields(upload);

    json!({
        "success": true,
        "data": data,
        "filePath": file_path,
        "width": image.width(),
        "height": image.height(),
        "imageScale": image_scale,
        "uploadSkipped": upload_skipped,
        "mediaType": media_type,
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
