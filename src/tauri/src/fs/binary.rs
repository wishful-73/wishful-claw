//! 二进制读写（T-239）。
//!
//! ## 为什么必须支持分片
//!
//! 视频抽帧只取一段，不能把整段文件搬进内存。`offset` / `length` 不传时
//! `start=0, length=文件长度`，与「整文件读」逐字等价。
//!
//! 64 MB 上限的理由：payload 过 IPC 要 base64（膨胀 ~33%），再大就该上流式协议，
//! 而不是继续加内存。这条路径正是历史上「反复读图把堆冲爆」的入口之一，别放开。

use std::path::Path;

use base64::Engine as _;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use super::args::{arg_path, arg_str, arg_u64, err_value, io_message};

/// 单次二进制读的上限。与 Electron `MAX_BINARY_READ_BYTES` 同口径：
/// payload 过 IPC 要 base64（膨胀 ~33%），再大就该走流式协议了。
const MAX_BINARY_READ_BYTES: u64 = 64 * 1024 * 1024;

pub(super) fn read_file_binary(args: &MpValue) -> JsonValue {
    let Some(path) = arg_path(args) else {
        return err_value("缺少 path 参数");
    };
    let path_ref = Path::new(&path);
    let Ok(meta) = std::fs::metadata(path_ref) else {
        return err_value(format!("{}: 文件不存在", path));
    };
    let size = meta.len();

    // 分片读（Electron S-145 §六同款）：视频抽帧只取一段，不能把整段搬进内存。
    // 不传 offset/length 时 start=0、length=文件长度，与「整文件读」逐字等价。
    let start = arg_u64(args, "offset").unwrap_or(0).min(size);
    let requested = arg_u64(args, "length").unwrap_or_else(|| size.saturating_sub(start));
    let byte_count = requested.min(size.saturating_sub(start));
    if byte_count > MAX_BINARY_READ_BYTES {
        return err_value(format!(
            "File too large to read into memory ({byte_count} bytes)"
        ));
    }
    match read_slice(path_ref, start, byte_count) {
        Ok(bytes) => json!({
            "data": base64::engine::general_purpose::STANDARD.encode(bytes)
        }),
        Err(err) => err_value(err),
    }
}

pub(super) fn read_slice(path: &Path, start: u64, len: u64) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path)
        .map_err(|e| io_message("打开", path, &e))?;
    file.seek(SeekFrom::Start(start))
        .map_err(|e| io_message("定位", path, &e))?;
    let mut buf = vec![0u8; len as usize];
    let mut filled = 0usize;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(err) => return Err(io_message("读取", path, &err)),
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

pub(super) fn write_file_binary(args: &MpValue) -> Result<JsonValue, String> {
    let path = arg_path(args).ok_or("fs:write-file-binary 缺 path")?;
    let encoded = arg_str(args, "content").ok_or("fs:write-file-binary 缺 content")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.as_bytes())
        .map_err(|e| format!("content 不是合法 base64: {e}"))?;
    let path_ref = Path::new(&path);
    if let Some(parent) = path_ref.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(path_ref, bytes).map_err(|e| io_message("写入二进制", path_ref, &e))?;
    Ok(json!(null))
}
