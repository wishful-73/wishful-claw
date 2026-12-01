//! 截图**上传份**的编码阶梯（T-537）。
//!
//! ## 为什么要跟落盘分开
//!
//! 落盘那份必须是能回读、能裁剪的原始像素 —— 模型之后 `Read` 这张图、或者用 `DesktopClick`
//! 按像素点，都得有全尺寸。但上游对**单张输入图**有体积上限，4K 屏的 PNG 一张就 4.5 MB
//! （base64 后 6 MB），发过去直接 400，一整轮 run 就断在截图这一步。
//!
//! 所以：**落盘留 PNG 全尺寸，上传走预算阶梯**。两份字节可以不同，`filePath` 指向的永远是
//! 那份全尺寸的。
//!
//! ## 阶梯
//!
//! | 步 | 编码 | 什么时候停 |
//! | --- | --- | --- |
//! | 1 | 原 PNG | base64 已在预算内（图小，零损失） |
//! | 2 | JPEG q92 | 同上 |
//! | 3 | JPEG q85 | 同上 |
//! | 4 | JPEG q75 | 同上 |
//! | 5 | 长边缩到 1568 + q85 | 同上（此时 `imageScale` < 1，坐标要按比例） |
//!
//! 全都不行就 `None` —— 调用方只回文字 + 落盘路径，别把不可能的图硬塞给上游。
//!
//! ## 为什么不一律缩放
//!
//! 缩了像素，`DesktopClick` 的绝对坐标就得按 `imageScale` 换算，多一层能错的算术。
//! 同一尺寸下只换编码能做到 `imageScale` 恒为 1，所以缩放放在最后一步。

use image::ImageEncoder as _;
use image::RgbaImage;

/// 单图上行的 base64 上限。1.0 MB 是保守值：主流视觉模型单图上限多在 5~20 MB，
/// 但走中转、带历史图、再加工具结果时，1 MB 一张才不会把单次请求顶爆。
pub(crate) const MAX_UPLOAD_BASE64_BYTES: usize = 1_000_000;

/// 同一尺寸下依次尝试的 JPEG 质量。按顺序试，第一个进预算的就停。
const JPEG_QUALITIES: [u8; 3] = [92, 85, 75];

/// 缩放档的长边上限。1568 是几家常被抄的视觉模型侧上限，缩到这里还能看清界面文字。
const MAX_LONG_EDGE: u32 = 1568;

/// 缩放档用的 JPEG 质量。
const SCALED_QUALITY: u8 = 85;

/// 要发给上游的那一份。
pub(crate) struct Upload {
    pub(crate) bytes: Vec<u8>,
    pub(crate) media_type: &'static str,
    /// 上传像素 ÷ 物理像素。1.0 表示没缩，绝对坐标可以直接用。
    pub(crate) image_scale: f64,
}

/// base64 编码后的长度（不真编码，只算）。`n` 是原始字节数。
pub(crate) fn base64_len(raw_bytes: usize) -> usize {
    raw_bytes.div_ceil(3) * 4
}

/// 按阶梯挑一份能进预算的上传字节。`png` 是已经编好的全尺寸 PNG（落盘也用这份）。
pub(crate) fn encode_for_upload(image: &RgbaImage, png: &[u8]) -> Option<Upload> {
    if base64_len(png.len()) <= MAX_UPLOAD_BASE64_BYTES {
        return Some(Upload {
            bytes: png.to_vec(),
            media_type: "image/png",
            image_scale: 1.0,
        });
    }

    let (width, height) = (image.width(), image.height());
    let rgb = to_rgb(image);
    for quality in JPEG_QUALITIES {
        let bytes = encode_jpeg(&rgb, width, height, quality)?;
        if base64_len(bytes.len()) <= MAX_UPLOAD_BASE64_BYTES {
            return Some(Upload {
                bytes,
                media_type: "image/jpeg",
                image_scale: 1.0,
            });
        }
    }

    // 同尺寸怎么压都超预算 ⇒ 才动像素。缩完再算一次比例，交给调用方写进 `imageScale`。
    let scaled = shrink_to_long_edge(image, MAX_LONG_EDGE);
    let scale = scaled.width() as f64 / width as f64;
    let rgb = to_rgb(&scaled);
    let bytes = encode_jpeg(&rgb, scaled.width(), scaled.height(), SCALED_QUALITY)?;
    if base64_len(bytes.len()) <= MAX_UPLOAD_BASE64_BYTES {
        return Some(Upload {
            bytes,
            media_type: "image/jpeg",
            image_scale: scale,
        });
    }
    None
}

/// RGBA → RGB。截图没有透明通道可言（alpha 恒 255），直接丢 alpha，
/// 不跟 `DynamicImage::to_rgb8` 那样多做一次整图克隆。
fn to_rgb(image: &RgbaImage) -> Vec<u8> {
    let mut rgb = Vec::with_capacity(image.width() as usize * image.height() as usize * 3);
    for pixel in image.pixels() {
        rgb.extend_from_slice(&pixel.0[..3]);
    }
    rgb
}

fn encode_jpeg(rgb: &[u8], width: u32, height: u32, quality: u8) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
        .write_image(rgb, width, height, image::ExtendedColorType::Rgb8)
        .ok()?;
    Some(out)
}

/// 长边缩到 `limit` 以内；本来就够小就原样克隆。
fn shrink_to_long_edge(image: &RgbaImage, limit: u32) -> RgbaImage {
    let (width, height) = (image.width(), image.height());
    let longest = width.max(height);
    if longest <= limit {
        return image.clone();
    }
    let ratio = limit as f64 / longest as f64;
    let new_width = ((width as f64 * ratio).round() as u32).max(1);
    let new_height = ((height as f64 * ratio).round() as u32).max(1);
    // 界面文字在缩小后最容易糊，用 Lanczos3 而不是最近邻。
    image::imageops::resize(
        image,
        new_width,
        new_height,
        image::imageops::FilterType::Lanczos3,
    )
}
