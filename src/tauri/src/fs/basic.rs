//! 基础文件操作（T-239）。
//!
//! ## 「失败给空值」不是偷懒，是渲染层依赖的形状
//!
//! - `read-file` 读不到 / 是目录 ⇒ **空字符串**
//! - `read-text-file-lines` 读不到 ⇒ **null**
//! - `list-dir` 失败 ⇒ **空数组**
//! - `stat-path` 失败 ⇒ **null**
//!
//! 这些是前端 `Array.isArray` / 空值判断的输入。改成抛错会让界面直接崩，
//! 所以哪怕看起来像 bug 也照抄 Electron。
//!
//! 两个「读全文」通道行为完全一致，**唯一差别就是读不到时给 `""` 还是 `null`** ——
//! 这个差异由 `missing` 参数控制，不能合并成一个函数后各调一次了事（参数丢了就退化了）。

use std::path::Path;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::log;

use super::args::{arg_bool, arg_path, arg_str, io_message};

/// `empty` 决定读不到时返回什么：`""` 还是 `"null"`。
pub(super) fn read_file(args: &MpValue, missing: &str) -> JsonValue {
    let Some(path) = arg_path(args) else {
        return json!("");
    };
    match std::fs::read_to_string(&path) {
        Ok(content) => json!(content),
        Err(err) => {
            // ENOENT / EISDIR ⇒ 按「空文件」处理，与 Electron 一致
            let quiet = matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidInput
            ) || (err.raw_os_error() == Some(21)); // EISDIR on Unix
            if quiet {
                if missing == "null" {
                    json!(null)
                } else {
                    json!("")
                }
            } else if missing == "null" {
                json!(null)
            } else {
                log::log_from(
                    "fs",
                    &format!("读文件 `{path}` 失败（按空文件处理）: {err}"),
                );
                json!("")
            }
        }
    }
}

pub(super) fn write_file(args: &MpValue) -> Result<JsonValue, String> {
    let path = arg_path(args).ok_or("fs:write-file 缺 path")?;
    let content = arg_str(args, "content").unwrap_or_default();
    let path_ref = Path::new(&path);
    if let Some(parent) = path_ref.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| io_message("创建父目录", parent, &e))?;
    }
    std::fs::write(path_ref, content.as_bytes())
        .map_err(|e| io_message("写文件", path_ref, &e))?;
    Ok(json!(null))
}

pub(super) fn stat_path(args: &MpValue) -> JsonValue {
    let Some(path) = arg_path(args) else {
        return json!(null);
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return json!(null);
    };
    // mtime 要的是**毫秒**（Electron `stat.mtimeMs`），Rust 的 SystemTime 精确到纳秒
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    json!({
        "isDirectory": meta.is_dir(),
        "isFile": meta.is_file(),
        "size": meta.len(),
        "mtime": mtime,
    })
}

pub(super) fn list_dir(args: &MpValue) -> JsonValue {
    let Some(path) = arg_path(args) else {
        return json!([]);
    };
    let Ok(entries) = std::fs::read_dir(&path) else {
        return json!([]);
    };
    // 分隔符跟随入参：Windows 路径用 `\`，POSIX 风格用 `/`（照抄 Electron `fs-handlers.ts:113`）
    let sep = if path.contains('/') && !path.contains('\\') {
        "/"
    } else {
        "\\"
    };
    let trimmed = path.trim_end_matches(['\\', '/']);
    let items: Vec<JsonValue> = entries
        .flatten()
        .map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            json!({
                "name": name,
                "type": if is_dir { "directory" } else { "file" },
                "path": format!("{trimmed}{sep}{name}"),
            })
        })
        .collect();
    json!(items)
}

pub(super) fn mkdir(args: &MpValue) -> Result<JsonValue, String> {
    let path = arg_path(args).ok_or("fs:mkdir 缺 path")?;
    let recursive = arg_bool(args, "recursive").unwrap_or(true);
    let path_ref = Path::new(&path);
    let result = if recursive {
        std::fs::create_dir_all(path_ref)
    } else {
        std::fs::create_dir(path_ref)
    };
    result.map_err(|e| io_message("创建目录", path_ref, &e))?;
    Ok(json!(null))
}

pub(super) fn delete_path(args: &MpValue) -> Result<JsonValue, String> {
    let path = arg_path(args).ok_or("fs:delete 缺 path")?;
    let path_ref = Path::new(&path);
    let Ok(meta) = std::fs::metadata(path_ref) else {
        // 不存在 ⇒ 静默成功（Electron 侧 `stat` 失败也直接 return）
        return Ok(json!(null));
    };
    let result = if meta.is_dir() {
        std::fs::remove_dir_all(path_ref)
    } else {
        std::fs::remove_file(path_ref)
    };
    result.map_err(|e| io_message("删除", path_ref, &e))?;
    Ok(json!(null))
}

pub(super) fn move_path(args: &MpValue) -> Result<JsonValue, String> {
    let from = arg_str(args, "from").ok_or("fs:move 缺 from")?;
    let to = arg_str(args, "to").ok_or("fs:move 缺 to")?;
    // 目标父目录不存在时 rename 会失败，先补上 —— 调用方通常只给最终路径
    if let Some(parent) = Path::new(&to).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::rename(&from, &to).map_err(|e| {
        io_message("移动", Path::new(&from), &e)
    })?;
    Ok(json!(null))
}
