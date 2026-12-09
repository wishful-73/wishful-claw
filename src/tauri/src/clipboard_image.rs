//! 剪贴板图片通道（T-074 / t3-iter-2，2026-11-05）。
//!
//! ## 分工
//!
//! 这个文件只管**图片**这一半：`clipboard:read-image` / `clipboard:write-image`，
//! 以及「把一个图片条目重新写进系统剪贴板」这个内部动作（`copy_entry` 要用）。
//! 通道分发、历史面板、回填按键留在 `clipboard.rs`。
//!
//! 拆开的理由与 `shortcut_keys` 相同：这一半是**纯数据变换** —— 路径守卫、base64、
//! 解码成 RGBA —— 可以单测；另一半要碰窗口、剪贴板锁、`SendInput`，只能真机验。
//!
//! ## 为什么需要它
//!
//! 剪贴板历史窗口（`src/renderer/src/clipboard/main.tsx`）要显示图片条目的缩略图，
//! 走 `clipboard:read-image` 拿 data URL；聊天窗的「复制图片」和预览面板要写系统剪贴板，
//! 走 `clipboard:write-image`。渲染层没有直接写剪贴板的能力，**真正的写入只能发生在壳**。
//!
//! 壳侧原来一条都没实现，兜底会把它们猜成 `clipboard/read-image` 发给 worker ——
//! worker 没有这个方法，表现是：剪贴板窗口里所有图片条目只剩占位图标，
//! 点「复制图片」静默失败（`writeBase64ImageToClipboard` 只在拿到 `error` 时才抛）。
//!
//! ## 语义照抄旧实现（`src/main/clipboard-enhancer.ts:426/444`）
//!
//! 1. **read**：只接受 `clipboard-images` 目录下的**纯文件名** ——
//!    旧实现用 `file !== basename(file)` 挡路径穿越，这里等价地拒绝两种分隔符与盘符冒号。
//!    成功返回 `{ dataUrl: 'data:image/png;base64,...' }`，失败返回 `{ error }`。
//! 2. **write**：容错接受整个 data URL（按第一个 `,` 切），空数据报 `Missing image data`，
//!    解不出图报 `Unsupported image data`，成功返回 `{}`。
//!
//! **两条都永远不抛 Err** —— 照旧实现的写法，失败走 `{ error }` 字段。
//! 抛 Err 会让 msgpack 线上返回「编码过的 error」，调用方 `result?.error` 拿到 undefined，
//! 错误就被彻底吞掉。

use std::path::{Path, PathBuf};

use base64::Engine as _;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::map_str;

/// 图片条目落盘目录名。对齐旧实现 `clipboard-enhancer.ts:56` 的 `IMAGES_DIR`。
pub const IMAGES_DIR_NAME: &str = "clipboard-images";

// ─────────────────────────── write ───────────────────────────

/// 图片条目回填：读文件 → 解码 → 写剪贴板。返回 `boolean`。
pub async fn async_wrap_image_write(images_dir: &Path, file: &str) -> JsonValue {
    let path = match resolve_image_path(images_dir, file) {
        Ok(path) => path,
        Err(_) => return json!(false),
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return json!(false);
    };
    let Some(image) = decode_rgba(&bytes) else {
        return json!(false);
    };
    let ok = tauri::async_runtime::spawn_blocking(move || {
        write_to_clipboard(image).is_ok()
    })
    .await
    .unwrap_or(false);
    json!(ok)
}

/// 把 base64（可能裹着 data URL 前缀）写进系统剪贴板。
pub async fn write_image(args: &MpValue) -> JsonValue {
    let raw = map_str(args, "data").unwrap_or_default();
    let base64 = extract_base64(&raw);
    if base64.trim().is_empty() {
        return json!({ "error": "Missing image data" });
    }

    // Node 的 `Buffer.from(x, 'base64')` 对非法字符是宽容的（直接忽略），
    // 最终由 `nativeImage.createFromBuffer` 判空。这里解码失败和「解不出图」
    // 走同一个文案，调用方看到的错误与旧实现一致。
    let bytes = match base64::engine::general_purpose::STANDARD.decode(base64.trim().as_bytes()) {
        Ok(bytes) => bytes,
        Err(_) => return json!({ "error": "Unsupported image data" }),
    };

    let Some(image) = decode_rgba(&bytes) else {
        return json!({ "error": "Unsupported image data" });
    };

    // 剪贴板 API 是同步阻塞的（Windows 上要抢剪贴板锁，可能等到别的进程释放），
    // 放 spawn_blocking 里跑，别堵住消息泵。
    match tauri::async_runtime::spawn_blocking(move || write_to_clipboard(image)).await {
        Ok(Ok(())) => json!({}),
        Ok(Err(error)) => json!({ "error": error }),
        Err(error) => json!({ "error": error.to_string() }),
    }
}

// ─────────────────────────── read ───────────────────────────

/// 从 `images_dir` 里读一个图片条目，转成 data URL。
///
/// 抽成这个签名（而不是直接收 `&AppState`）是为了让单测**直接打生产实现** ——
/// 上一轮 `skills.rs` / `extension.rs` 都踩过「测试里把逻辑抄一遍，生产代码改坏照样绿」。
pub fn read_image(images_dir: &Path, file: &str) -> JsonValue {
    let path = match resolve_image_path(images_dir, file) {
        Ok(path) => path,
        Err(error) => return json!({ "error": error }),
    };

    match std::fs::read(&path) {
        // 旧实现对空文件单独给文案：空文件不是「读失败」，是条目本身坏了
        Ok(bytes) if bytes.is_empty() => json!({ "error": "Empty image file" }),
        Ok(bytes) => json!({
            "dataUrl": format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&bytes)
            ),
        }),
        Err(error) => json!({ "error": error.to_string() }),
    }
}

/// 把用户给的 `file` 解析成目录内的绝对路径，顺便挡掉路径穿越。
///
/// **两种形状都认**（T-597，2026-12-09）：
/// - `2026-12/abc.png` —— 新写法，按月分目录（`clipboard-images/{yyyy-MM}/`）；
/// - `abc.png` —— 老写法（平铺），存量条目一个都不迁移，照样读得出来。
///
/// 月份段只认 `yyyy-MM` 四个数字 + 连字符 + 两个数字，其余一律拒绝 ——
/// 这条是 `file !== basename(file)` 那个守卫的等价物，不能让 `../` 混进来。
pub(crate) fn resolve_image_path(images_dir: &Path, file: &str) -> Result<PathBuf, String> {
    if let Some((month, name)) = file.split_once('/') {
        if !is_month_dir(month) || !is_plain_file_name(name) {
            return Err("Invalid image file".to_string());
        }
        return Ok(images_dir.join(month).join(name));
    }
    if !is_plain_file_name(file) {
        return Err("Invalid image file".to_string());
    }
    Ok(images_dir.join(file))
}

/// 月份目录名：`yyyy-MM`，本地时间分月（与 `images/` 同一口径）。
///
/// 月份段卡在 `01..=12`：写盘只会产出合法月份，`2026-13` 这种只可能来自
/// 脏数据或构造的请求，一律当穿越挡掉。
pub(crate) fn is_month_dir(month: &str) -> bool {
    let bytes = month.as_bytes();
    if bytes.len() != 7
        || !bytes[..4].iter().all(u8::is_ascii_digit)
        || bytes[4] != b'-'
        || !bytes[5..].iter().all(u8::is_ascii_digit)
    {
        return false;
    }
    let mm = (bytes[5] - b'0') * 10 + (bytes[6] - b'0');
    (1..=12).contains(&mm)
}

/// 删掉一个图片条目的文件（T-597：条目淘汰了，盘上那份也得跟着走）。
///
/// 返回是否「已经不在了」。文件本来就不算失败（同一条目可能被淘汰两次，
/// 或者用户手工删过）—— 只有真的删不掉（占用、只读）才回 `false`。
pub(crate) fn remove_image_file(images_dir: &Path, file: &str) -> bool {
    match resolve_image_path(images_dir, file) {
        Ok(path) => match std::fs::remove_file(&path) {
            Ok(()) => true,
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        },
        Err(_) => false,
    }
}

/// 是否是「纯文件名」—— 等价于旧实现的 `file === basename(file)`。
///
/// Node 的 `path.win32.basename` 同时把 `/` 和 `\` 当分隔符，所以 `a/b.png` 与
/// `a\b.png` 的 basename 都不等于原串；`C:x.png` 的 basename 是 `x.png`，同样不等。
/// 这里三种情况一并拒掉，另外拒掉空串与 `.`/`..`（basename 会原样返回它们）。
fn is_plain_file_name(file: &str) -> bool {
    if file.is_empty() || file == "." || file == ".." {
        return false;
    }
    !file.contains(['/', '\\', ':', '\0'])
}

/// 容错切掉 data URL 头。旧实现用 `raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw`，
/// 取的是**第一个**逗号 —— 这里同样。
fn extract_base64(raw: &str) -> &str {
    match raw.find(',') {
        Some(index) => &raw[index + 1..],
        None => raw,
    }
}

/// 解码成剪贴板要的 RGBA8。返回 `(width, height, bytes)`。
///
/// 返回元组而不是 `arboard::ImageData`，是为了让单测不依赖剪贴板本身。
///
/// ⚠️ 末尾那个零尺寸守卫是**防御性**的：`image` crate 解不出 0 宽/0 高的图，
/// 构造不出能触发它的样本，所以它**没有测试覆盖**（变异测试实测：删掉它 6 个测试全绿）。
/// 保留是因为剪贴板 API 对 0 尺寸会行为未定义，宁可多一行。
fn decode_rgba(bytes: &[u8]) -> Option<(usize, usize, Vec<u8>)> {
    let decoded = image::load_from_memory(bytes).ok()?;
    let rgba = decoded.to_rgba8();
    let (width, height) = rgba.dimensions();
    if width == 0 || height == 0 {
        return None;
    }
    Some((width as usize, height as usize, rgba.into_raw()))
}

fn write_to_clipboard(image: (usize, usize, Vec<u8>)) -> Result<(), String> {
    let (width, height, bytes) = image;
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard
        .set_image(arboard::ImageData {
            width,
            height,
            bytes: bytes.into(),
        })
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个独立的临时目录，避免并发测试互相踩。
    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "wishful-clipboard-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("临时目录建不出来");
        dir
    }

    /// 生成一张 2×1 的真 PNG 字节。
    fn sample_png() -> Vec<u8> {
        let buffer = image::RgbaImage::from_pixel(2, 1, image::Rgba([10, 20, 30, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(buffer)
            .write_to(&mut out, image::ImageFormat::Png)
            .expect("PNG 编码失败");
        out.into_inner()
    }

    #[test]
    fn plain_file_name_matches_node_basename() {
        // 纯文件名：放行
        for ok in ["a.png", "0f3a.png", "带中文.png", "a.b.c.png"] {
            assert!(is_plain_file_name(ok), "应放行: {ok}");
        }
        // 路径穿越 / 分隔符 / 盘符 / 空串：一律拒绝
        for bad in [
            "",
            ".",
            "..",
            "../secret.png",
            "..\\secret.png",
            "a/b.png",
            "a\\b.png",
            "C:x.png",
            "C:\\x.png",
        ] {
            assert!(!is_plain_file_name(bad), "应拒绝: {bad:?}");
        }
    }

    #[test]
    fn read_image_returns_png_data_url() {
        let dir = temp_dir("read-ok");
        let png = sample_png();
        std::fs::write(dir.join("abc.png"), &png).unwrap();

        let value = read_image(&dir, "abc.png");
        let url = value["dataUrl"].as_str().expect("缺 dataUrl");
        assert!(url.starts_with("data:image/png;base64,"));

        let encoded = url.strip_prefix("data:image/png;base64,").unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .expect("base64 解不回来");
        assert_eq!(decoded, png, "回传的字节必须与原文件一致");
        assert!(value.get("error").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_image_reports_traversal_without_touching_disk() {
        let dir = temp_dir("read-traversal");
        // 目录外面真的放一个文件，若守卫失效就会被读到
        let outside = dir.parent().unwrap().join("wishful-clipboard-outside.png");
        std::fs::write(&outside, sample_png()).unwrap();

        let value = read_image(&dir, "../wishful-clipboard-outside.png");
        assert_eq!(value["error"], "Invalid image file");
        assert!(value.get("dataUrl").is_none());

        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_image_reports_empty_and_missing() {
        let dir = temp_dir("read-bad");
        std::fs::write(dir.join("empty.png"), b"").unwrap();

        assert_eq!(read_image(&dir, "empty.png")["error"], "Empty image file");

        // 不存在的文件：有 error，没 dataUrl
        let missing = read_image(&dir, "nope.png");
        assert!(missing["error"].is_string(), "缺 error: {missing}");
        assert!(missing.get("dataUrl").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T-597：新条目按 `{yyyy-MM}/名字` 存，读、写回填、删除三处都得认这条形状。
    #[test]
    fn month_directory_entries_resolve_and_delete() {
        let dir = temp_dir("month");
        let month = dir.join("2026-12");
        std::fs::create_dir_all(&month).unwrap();
        let png = sample_png();
        std::fs::write(month.join("abc.png"), &png).unwrap();

        // 读得出（data URL 与原文件一致）
        let value = read_image(&dir, "2026-12/abc.png");
        assert!(value["dataUrl"].is_string(), "按月目录读不出来: {value}");

        // 删除：文件真的消失；再删一次也算成功（幂等，调用方只计数）
        assert!(remove_image_file(&dir, "2026-12/abc.png"));
        assert!(!month.join("abc.png").exists(), "盘上那份没删掉");
        assert!(remove_image_file(&dir, "2026-12/abc.png"));
    }

    /// 月份段是唯一允许的子目录形状，其余一切带分隔符的写法照样拒绝。
    #[test]
    fn month_directory_guard_rejects_traversal() {
        assert!(is_month_dir("2026-12"));
        for bad in ["2026-13", "26-12", "2026_12", "2026-1", "2026-123", "../etc", ""] {
            assert!(!is_month_dir(bad), "应拒绝: {bad:?}");
        }

        let dir = temp_dir("month-guard");
        for bad in [
            "2026-12/../../secret.png",
            "2026-12/a/b.png",
            "2026-12/..",
            "202612/abc.png",
            "../2026-12/abc.png",
            "2026-12\\abc.png",
        ] {
            assert!(resolve_image_path(&dir, bad).is_err(), "应拒绝: {bad:?}");
        }
        // 老写法（平铺）继续放行 —— 存量条目不做迁移
        assert_eq!(
            resolve_image_path(&dir, "abc.png").unwrap(),
            dir.join("abc.png")
        );
        assert_eq!(
            resolve_image_path(&dir, "2026-12/abc.png").unwrap(),
            dir.join("2026-12").join("abc.png")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_base64_strips_first_comma_only() {
        assert_eq!(extract_base64("data:image/png;base64,AAAA"), "AAAA");
        assert_eq!(extract_base64("AAAA"), "AAAA");
        assert_eq!(extract_base64(""), "");
        // 只按第一个逗号切，后面的原样保留（base64 本身不含逗号，但容错不能靠这个假设）
        assert_eq!(extract_base64("data:image/png;base64,A,B"), "A,B");
    }

    #[test]
    fn decode_rgba_sizes_and_rejects_garbage() {
        let (width, height, bytes) = decode_rgba(&sample_png()).expect("真 PNG 必须解得开");
        assert_eq!((width, height), (2, 1));
        assert_eq!(bytes.len(), 2 * 1 * 4, "RGBA8 每像素 4 字节");

        // JSON 当图片传进来 → 解不出
        assert!(decode_rgba(b"{\"not\":\"an image\"}").is_none());
        assert!(decode_rgba(b"").is_none());
    }
}
