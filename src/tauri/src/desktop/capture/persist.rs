//! PNG 编码与落盘：`{dataRoot}/screenshots/{yyyy-MM}/{内容哈希}.png`。
//!
//! 拆自 `desktop/capture.rs`（T-239）。落盘失败不是致命错误 —— base64 还在报文里，
//! 模型照样看得见图，只是历史消息里回读不到文件。

use std::path::{Path, PathBuf};

use sha2::Digest as _;

pub(crate) fn encode_png(image: &image::RgbaImage) -> Result<Vec<u8>, String> {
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
pub(super) fn screenshot_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("screenshots").join(local_year_month())
}

/// 本地时间的 `yyyy-MM`。用 UTC 会把月初/月末的截图分到错误的月份。
pub fn local_year_month() -> String {
    let time = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:04}-{:02}", time.wYear, time.wMonth)
}

/// 按内容哈希取名：同一帧重复捕获落同一个文件，不涨盘。
pub fn content_file_name(png: &[u8]) -> String {
    let digest = sha2::Sha256::digest(png);
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("{hex}.png")
}

/// 落盘。失败不是致命错误 —— base64 还在报文里，模型照样看得见图，
/// 只是历史消息里回读不到文件。返回值换成 `None` 而不是 `Err`。
pub(super) fn persist_png(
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
