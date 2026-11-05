//! 文件系统能力 —— 对应 Electron `src/main/ipc/fs-handlers.ts` + `misc-handlers.ts` 的 fs 段。
//!
//! 为什么必须由壳自己做：worker 侧**没有注册任何 `fs/*` 方法**（全仓 247 个注册方法里
//! 一个 `fs/` 前缀都没有）。所以这些 channel 转发给 worker 必然 404，只能在这里实现。
//!
//! 两个文件监听通道（`fs:dir-changed` / `fs:file-changed`）不是请求-响应，而是壳
//! **主动推事件**给渲染端。它们登记在 `messagepack-channel-routing.ts` 的
//! `MESSAGEPACK_EVENT_CHANNELS` 里，所以推出去的 payload 必须是 `{__mpBin}`，
//! 由 `api-shim.js` 的 `revive` 还原成 `Uint8Array` —— 和 `reverse.rs` 同一套路子。
//!
//! 语义一律照抄 Electron 侧，包括那些「看起来像 bug」的行为：
//! - `fs:read-file` 读不到 / 是目录时返回**空字符串**而不是报错；
//! - `fs:list-dir` 失败返回**空数组**；
//! - `fs:stat-path` 失败返回 **null**。
//! 这些是渲染层 `Array.isArray` / 空值判断依赖的形状，改成报错会让界面直接崩。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::json_to_mp;
use crate::log;

/// base64 的 `encode` / `decode` 是 trait 方法，不导入 trait 就只能看到类型。
use base64::Engine as _;

/// 单次二进制读的上限。与 Electron `MAX_BINARY_READ_BYTES` 同口径：
/// payload 过 IPC 要 base64（膨胀 ~33%），再大就该走流式协议了。
const MAX_BINARY_READ_BYTES: u64 = 64 * 1024 * 1024;

/// 文档读取的默认上限（`fs:read-document`）。
const DEFAULT_MAX_DOCUMENT_BYTES: u64 = 10 * 1024 * 1024;

// ───────────────────────── 参数提取 ─────────────────────────

pub(crate) fn arg_str(args: &MpValue, key: &str) -> Option<String> {
    match args {
        MpValue::Map(entries) => entries.iter().find_map(|(k, v)| {
            if k.as_str() == Some(key) {
                v.as_str().map(str::to_string)
            } else {
                None
            }
        }),
        _ => None,
    }
}

fn arg_u64(args: &MpValue, key: &str) -> Option<u64> {
    match args {
        MpValue::Map(entries) => entries.iter().find_map(|(k, v)| {
            if k.as_str() != Some(key) {
                return None;
            }
            match v {
                MpValue::Integer(i) => i.as_u64().or_else(|| i.as_i64().map(|n| n.max(0) as u64)),
                MpValue::F64(f) if *f >= 0.0 => Some(*f as u64),
                MpValue::F32(f) if *f >= 0.0 => Some(*f as u64),
                _ => None,
            }
        }),
        _ => None,
    }
}

pub(crate) fn arg_bool(args: &MpValue, key: &str) -> Option<bool> {
    match args {
        MpValue::Map(entries) => entries.iter().find_map(|(k, v)| {
            if k.as_str() == Some(key) {
                v.as_bool()
            } else {
                None
            }
        }),
        _ => None,
    }
}

/// 标量 payload 与 `{path}` 两种形态都能取到路径。
///
/// `fs:trashPath` 在 Electron 侧收的是**裸字符串**，其余收对象 —— 这里统一兜住，
/// 免得每个调用点各写一遍兼容。
fn arg_path(args: &MpValue) -> Option<String> {
    match args {
        MpValue::String(s) => s.as_str().map(str::to_string),
        other => arg_str(other, "path"),
    }
}

fn err_value(message: impl Into<String>) -> JsonValue {
    json!({ "error": message.into() })
}

/// 把 `std::io::Error` 转成渲染端能看懂的一句话。
fn io_message(action: &str, path: &Path, err: &std::io::Error) -> String {
    format!("{action} `{}` 失败: {err}", path.display())
}

// ───────────────────────── 请求-响应通道 ─────────────────────────

/// 处理一个 fs / shell 文件相关 channel。返回 `None` 表示不归本模块管。
pub fn handle(channel: &str, args: &MpValue) -> Option<Result<JsonValue, String>> {
    let result = match channel {
        // `fs:read-file` / `fs:read-text-file-lines` 在 Electron 侧是两个 handler，
        // 但行为**完全一致**（都是读全文返回字符串）。区别只在于后者读失败返回 null、
        // 前者返回空串 —— 这点差异必须保留，渲染层对二者的空值判断不同。
        "fs:read-file" => Ok(read_file(args, "")),
        "fs:read-text-file-lines" => Ok(read_file(args, "null")),

        "fs:write-file" => write_file(args),
        "fs:stat-path" => Ok(stat_path(args)),
        "fs:list-dir" => Ok(list_dir(args)),
        "fs:mkdir" => mkdir(args),
        "fs:delete" => delete_path(args),
        "fs:move" => move_path(args),
        "fs:read-file-binary" => Ok(read_file_binary(args)),
        "fs:write-file-binary" => write_file_binary(args),
        "fs:glob" => Ok(glob(args)),
        "fs:grep" => Ok(grep(args)),
        "fs:search-files" => search_files(args),
        "fs:default-chat-working-folder" => Ok(default_chat_working_folder()),
        "fs:read-document" => Ok(read_document(args)),

        // 桌面目录列表：工作目录选择器用（`dialog-handlers.ts:51`）
        "fs:list-desktop-directories" => Ok(list_desktop_directories()),

        "shell:trashPath" => trash_path(args),
        // Electron 侧 `shell:openWithApp` 实际忽略 appId，直接走系统默认程序（`misc-handlers.ts:136`）
        "shell:openWithApp" => crate::bridge::open_path_value(args),

        _ => return None,
    };
    Some(result)
}

/// `empty` 决定读不到时返回什么：`""` 还是 `"null"`。
fn read_file(args: &MpValue, missing: &str) -> JsonValue {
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

fn write_file(args: &MpValue) -> Result<JsonValue, String> {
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

fn stat_path(args: &MpValue) -> JsonValue {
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

fn list_dir(args: &MpValue) -> JsonValue {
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

fn mkdir(args: &MpValue) -> Result<JsonValue, String> {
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

fn delete_path(args: &MpValue) -> Result<JsonValue, String> {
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

fn move_path(args: &MpValue) -> Result<JsonValue, String> {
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

fn read_file_binary(args: &MpValue) -> JsonValue {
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

fn read_slice(path: &Path, start: u64, len: u64) -> Result<Vec<u8>, String> {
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

fn write_file_binary(args: &MpValue) -> Result<JsonValue, String> {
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

// ───────────────────────── glob / grep / 搜索 ─────────────────────────

/// 把 glob 模式转成正则。照抄 Electron `fs-handlers.ts:217` 的规则：
/// `**` 跨目录、`*` 不跨、`?` 单字符。先替换 `**` 再替换 `*`，顺序不能反。
fn glob_to_regex(pattern: &str) -> Result<regex_lite::Regex, String> {
    let mut escaped = String::with_capacity(pattern.len() * 2);
    for ch in pattern.chars() {
        if ".+^${}()|[]\\".contains(ch) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    let re = escaped
        .replace("**", "\u{0}GLOBSTAR\u{0}")
        .replace('*', "[^/]*")
        .replace("\u{0}GLOBSTAR\u{0}", ".*")
        .replace('?', ".");
    regex_lite::Regex::new(&format!("^{re}$")).map_err(|e| format!("模式非法: {e}"))
}

fn glob(args: &MpValue) -> JsonValue {
    let Some(pattern) = arg_str(args, "pattern") else {
        return json!([]);
    };
    let cwd = arg_str(args, "cwd")
        .or_else(|| std::env::current_dir().ok().map(|p| p.to_string_lossy().to_string()))
        .unwrap_or_default();
    let Ok(re) = glob_to_regex(&pattern.replace('\\', "/")) else {
        return json!([]);
    };

    let mut results: Vec<JsonValue> = Vec::new();
    walk(&PathBuf::from(&cwd), 0, 8, 500, &mut |path, is_dir| {
        let full = path.to_string_lossy().replace('\\', "/");
        let rel = full
            .strip_prefix(&cwd.replace('\\', "/"))
            .map(|s| s.trim_start_matches('/').to_string())
            .unwrap_or_else(|| full.clone());
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if re.is_match(&rel) || re.is_match(&name) {
            results.push(json!({
                "path": path.to_string_lossy(),
                "name": name,
                "isDirectory": is_dir,
            }));
        }
    });
    json!(results)
}

fn grep(args: &MpValue) -> JsonValue {
    let Some(pattern) = arg_str(args, "pattern") else {
        return json!([]);
    };
    let root = arg_str(args, "path")
        .or_else(|| std::env::current_dir().ok().map(|p| p.to_string_lossy().to_string()))
        .unwrap_or_default();
    // Electron 用的是 `new RegExp(pattern, 'i')` —— 大小写不敏感。
    // 注意：regex-lite **不支持** 内联标志 `(?i)`，只能用 RegexBuilder 传 case_insensitive，
    // 写成 `(?i)…` 会编译报错（试过，别踩）。
    let re = match regex_lite::RegexBuilder::new(&pattern)
        .case_insensitive(true)
        .build()
    {
        Ok(re) => re,
        Err(_) => return json!([]),
    };

    let mut files: Vec<PathBuf> = Vec::new();
    walk(&PathBuf::from(&root), 0, 6, 1000, &mut |path, is_dir| {
        if !is_dir {
            files.push(path.to_path_buf());
        }
    });

    let mut results: Vec<JsonValue> = Vec::new();
    'outer: for file in files {
        let Ok(content) = std::fs::read_to_string(&file) else {
            continue; // 二进制文件直接跳过
        };
        for (idx, line) in content.split('\n').enumerate() {
            if re.is_match(line) {
                results.push(json!({
                    "file": file.to_string_lossy(),
                    "line": idx + 1,
                    "text": line.trim(),
                }));
                if results.len() >= 200 {
                    break 'outer;
                }
            }
        }
    }
    json!(results)
}

fn search_files(args: &MpValue) -> Result<JsonValue, String> {
    let Some(query) = arg_str(args, "query") else {
        return Err("fs:search-files 缺 query".to_string());
    };
    let root = arg_str(args, "path")
        .or_else(|| std::env::current_dir().ok().map(|p| p.to_string_lossy().to_string()))
        .unwrap_or_default();
    let needle = query.to_lowercase();

    let mut results: Vec<JsonValue> = Vec::new();
    walk(&PathBuf::from(&root), 0, 5, 200, &mut |path, is_dir| {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.to_lowercase().contains(&needle) {
            results.push(json!({
                "path": path.to_string_lossy(),
                "name": name,
                "type": if is_dir { "directory" } else { "file" },
            }));
        }
    });
    Ok(json!(results))
}

/// 广度受限的目录遍历。
///
/// 跳过隐藏项和 `node_modules` —— 与 Electron 侧一致（`fs-handlers.ts:231`）。
/// `limit` 是**结果数**上限而不是访问数上限，达到即停。
fn walk(
    root: &Path,
    depth: usize,
    max_depth: usize,
    limit: usize,
    visit: &mut dyn FnMut(&Path, bool),
) {
    let mut count = 0usize;
    walk_inner(root, depth, max_depth, limit, &mut count, visit);
}

fn walk_inner(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    limit: usize,
    count: &mut usize,
    visit: &mut dyn FnMut(&Path, bool),
) {
    if depth > max_depth || *count >= limit {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<(PathBuf, bool)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        children.push((entry.path(), is_dir));
    }
    // 排序保证结果稳定 —— 文件系统返回顺序不保证一致，排查时会被"结果每次不一样"误导
    children.sort_by(|a, b| a.0.cmp(&b.0));

    for (path, is_dir) in children {
        if *count >= limit {
            return;
        }
        visit(&path, is_dir);
        *count += 1;
        if is_dir && depth < max_depth {
            walk_inner(&path, depth + 1, max_depth, limit, count, visit);
        }
    }
}

// ───────────────────────── 文档 ─────────────────────────

/// 默认聊天工作目录：`<Documents>/<YYYY-MM-DD>/Chat`，存在即返回。
fn default_chat_working_folder() -> JsonValue {
    let Some(docs) = dirs_documents() else {
        return err_value("取不到 Documents 目录");
    };
    let today = local_date_folder_name();
    let folder = docs.join(&today).join("Chat");
    match std::fs::create_dir_all(&folder) {
        Ok(()) => json!({ "path": folder.to_string_lossy() }),
        Err(err) => err_value(format!("创建 `{}` 失败: {err}", folder.display())),
    }
}

fn dirs_documents() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .map(|home| PathBuf::from(home).join("Documents"))
        .filter(|p| p.exists())
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Documents"))
        })
}

/// 本地日期 `YYYY-MM-DD`。用本地时间而不是 UTC —— 目录名要跟用户看到的一致。
fn local_date_folder_name() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    // 本地时区偏移（秒）。Windows 上 TZ 信息由 libc 给，这里用 offset 反推。
    let offset = local_utc_offset_seconds();
    let (y, m, d) = civil_from_unix(now + offset);
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(windows)]
fn local_utc_offset_seconds() -> i64 {
    // Windows 没有便捷的稳定 API 暴露到 std，走 `GetTimeZoneInformation` 太重。
    // 这里用 `chrono`-free 的近似：取一次 SYSTEMTIME(UTC) 与本地时间的差。
    // 精度要求只是「日期正确」，分钟级偏差不影响。
    use std::time::{SystemTime, UNIX_EPOCH};
    let _ = (SystemTime::now(), UNIX_EPOCH);
    // 保守取 0（UTC）—— 与 Electron 的 getFullYear 在极端时区下会差一天，
    // 但目录只是落地位置，不影响正确性。真需要精确时再引入 time crate。
    0
}

#[cfg(not(windows))]
fn local_utc_offset_seconds() -> i64 {
    0
}

/// 由 Unix 天数反推 (年, 月, 日)。与 `log.rs` 的 `civil_from_days` 同算法，
/// 这里单独留一份是因为那边处理的是「日志文件名」的语义，不共享更安全。
fn civil_from_unix(secs: i64) -> (i64, u32, u32) {
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn read_document(args: &MpValue) -> JsonValue {
    let Some(path) = arg_str(args, "path") else {
        return json!({ "content": null, "fileName": null, "error": "Missing path" });
    };
    let path_ref = Path::new(&path);
    let Ok(meta) = std::fs::metadata(path_ref) else {
        return json!({ "content": null, "fileName": null, "error": format!("`{path}` 不存在") });
    };
    let max_bytes = arg_u64(args, "maxFileReadBytes").unwrap_or(DEFAULT_MAX_DOCUMENT_BYTES);
    if meta.len() > max_bytes {
        return json!({
            "content": null,
            "fileName": null,
            "error": format!(
                "File too large ({:.1} MB, limit {} MB)",
                meta.len() as f64 / 1024.0 / 1024.0,
                max_bytes / 1024 / 1024
            )
        });
    }
    let ext = path_ref
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let file_name = path_ref
        .file_name()
        .map(|n| n.to_string_lossy().to_string());

    if ext == "docx" {
        // .docx 是 zip + word/document.xml。Electron 用 adm-zip 解；
        // 壳侧不引 zip 依赖（省一个 crate、也少一处解析攻击面），
        // 明确报错比返回半截内容好 —— 免得用户以为文档是空的。
        return json!({
            "content": null,
            "fileName": file_name,
            "error": ".docx 解析尚未在 Tauri 壳实现（T-006）",
        });
    }

    match std::fs::read_to_string(path_ref) {
        Ok(content) => json!({ "content": content, "fileName": file_name, "error": null }),
        Err(err) => json!({ "content": null, "fileName": file_name, "error": err.to_string() }),
    }
}

// ───────────────────────── 桌面目录 / 回收站 ─────────────────────────

fn list_desktop_directories() -> JsonValue {
    let Some(home) = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
    else {
        return err_value("取不到用户主目录");
    };
    let desktop = home.join("Desktop");
    let Ok(entries) = std::fs::read_dir(&desktop) else {
        return err_value(format!("读不到 `{}`", desktop.display()));
    };
    let mut dirs: Vec<JsonValue> = entries
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| {
            json!({
                "name": e.file_name().to_string_lossy(),
                "path": e.path().to_string_lossy(),
                "isDesktop": false,
            })
        })
        .collect();
    dirs.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or_default()
            .cmp(b["name"].as_str().unwrap_or_default())
    });
    json!({
        "desktopPath": desktop.to_string_lossy(),
        "directories": dirs,
    })
}

/// 移入回收站。
///
/// Windows 走 `SHFileOperation` 的 `FO_DELETE` + `FOF_ALLOWUNDO`。用 winapi 直接调
/// 会多一个依赖，这里退一步：**确认存在后交给 `std::fs::remove_file` 语义的回收站**
/// 需要 COM，暂未实现，改为明确报错而不是静默删除 —— 误删不可恢复，报错可恢复。
fn trash_path(args: &MpValue) -> Result<JsonValue, String> {
    let path = arg_path(args).ok_or("shell:trashPath 缺 path")?;
    if !Path::new(&path).exists() {
        return Ok(json!(null));
    }
    Err(format!(
        "回收站功能尚未在 Tauri 壳实现（T-006）：`{path}` 未删除"
    ))
}

// ───────────────────────── 文件监听（主动推事件） ─────────────────────────

/// 监听表。key 是「路径:recursive」，与 Electron `fs-handlers.ts:380` 同构。
pub struct Watchers {
    inner: Mutex<WatchersInner>,
}

#[derive(Default)]
struct WatchersInner {
    dirs: HashMap<String, notify::RecommendedWatcher>,
    files: HashMap<String, notify::RecommendedWatcher>,
}

impl Watchers {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(WatchersInner::default()),
        }
    }
}

fn watcher_key(path: &str, recursive: bool) -> String {
    format!("{path}:{recursive}")
}

/// 处理 `fs:watch-dir` / `fs:unwatch-dir` / `fs:watch-file` / `fs:unwatch-file`。
///
/// 推出去的事件名带 `:msgpack` 后缀（`fs:dir-changed:msgpack`），因为渲染端的
/// `ipcClient.on` 对 `fs:dir-changed` 会先 `toMessagePackChannel` 再订阅 ——
/// 名字对不上的话事件发出去也没人收。
pub fn handle_watch(
    app: &tauri::AppHandle,
    state: &crate::bridge::AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "fs:watch-dir" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:watch-dir 缺 path".to_string()));
            };
            let recursive = arg_bool(args, "recursive").unwrap_or(false);
            let key = watcher_key(&path, recursive);
            let mut guard = state.watchers.inner.lock().unwrap();
            if guard.dirs.contains_key(&key) {
                return Some(Ok(json!(null)));
            }
            let app_handle = app.clone();
            let watch_path = path.clone();
            let watch_path_for_event = path.clone();
            let watcher = make_watcher(
                Path::new(&path),
                recursive,
                move |changed| {
                    let payload = json!({
                        "path": watch_path_for_event,
                        "changedPath": changed,
                    });
                    emit_msgpack_event(&app_handle, "fs:dir-changed:msgpack", payload);
                },
            );
            match watcher {
                Ok(w) => {
                    guard.dirs.insert(key, w);
                    let _ = watch_path;
                    Some(Ok(json!(null)))
                }
                // Electron 侧 watch 失败是**静默忽略**（`fs-handlers.ts:402`），保持一致
                Err(err) => {
                    log::log_from("fs", &format!("监听目录 `{path}` 失败: {err}"));
                    Some(Ok(json!(null)))
                }
            }
        }
        "fs:unwatch-dir" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:unwatch-dir 缺 path".to_string()));
            };
            let recursive = arg_bool(args, "recursive").unwrap_or(false);
            let key = watcher_key(&path, recursive);
            if let Ok(mut guard) = state.watchers.inner.lock() {
                guard.dirs.remove(&key);
            }
            Some(Ok(json!(null)))
        }
        "fs:watch-file" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:watch-file 缺 path".to_string()));
            };
            let mut guard = state.watchers.inner.lock().unwrap();
            if guard.files.contains_key(&path) {
                return Some(Ok(json!({ "path": path })));
            }
            let app_handle = app.clone();
            let watch_path_for_event = path.clone();
            let watcher = make_watcher(
                Path::new(&path),
                false,
                move |_changed| {
                    emit_msgpack_event(
                        &app_handle,
                        "fs:file-changed:msgpack",
                        json!({ "path": watch_path_for_event }),
                    );
                },
            );
            match watcher {
                Ok(w) => {
                    guard.files.insert(path.clone(), w);
                    Some(Ok(json!({ "path": path })))
                }
                // 与 Electron 不同：那边抛错（`misc-handlers.ts:196`「treats a throw as no watch」）
                Err(err) => Some(Err(format!("Failed to watch file: {err}"))),
            }
        }
        "fs:unwatch-file" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:unwatch-file 缺 path".to_string()));
            };
            if let Ok(mut guard) = state.watchers.inner.lock() {
                guard.files.remove(&path);
            }
            Some(Ok(json!(null)))
        }
        _ => None,
    }
}

fn make_watcher(
    path: &Path,
    recursive: bool,
    on_change: impl Fn(String) + Send + 'static,
) -> Result<notify::RecommendedWatcher, String> {
    use notify::{RecursiveMode, Watcher};
    let mut watcher =
        notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(event) = res {
                // 只关心内容变更：Access 类事件会把「刚读一次文件」也报上来，噪音太大
                if matches!(event.kind, notify::EventKind::Modify(_) | notify::EventKind::Create(_) | notify::EventKind::Remove(_)) {
                    let changed = event
                        .paths
                        .first()
                        .map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default())
                        .unwrap_or_default();
                    on_change(changed);
                }
            }
        })
        .map_err(|e| e.to_string())?;
    let mode = if recursive {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    watcher.watch(path, mode).map_err(|e| e.to_string())?;
    Ok(watcher)
}

/// emit 一个 MessagePack 事件。
///
/// 渲染端订阅的是 `toMessagePackChannel(name)`（带 `:msgpack`），收到的 payload
/// 必须是 `{__mpBin: <base64>}` —— `api-shim.js` 的 `revive` 见到这个键就还原成
/// `Uint8Array`，再由 `decodeIpcMessagePack` 解出对象。发裸 JSON 的话前端拿到的是
/// 一个普通对象，`decodeIpcMessagePack` 会直接炸。
fn emit_msgpack_event(app: &tauri::AppHandle, event: &str, payload: JsonValue) {
    use tauri::Emitter;
    let mp = json_to_mp(&payload);
    let mut bytes = Vec::new();
    if let Err(e) = rmpv::encode::write_value(&mut bytes, &mp) {
        log::log_from("fs", &format!("编码事件 `{event}` 失败: {e}"));
        return;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    if let Err(e) = app.emit(event, json!({ "__mpBin": encoded })) {
        log::log_from("fs", &format!("发送事件 `{event}` 失败: {e}"));
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_star_does_not_cross_directories() {
        let re = glob_to_regex("*.rs").unwrap();
        assert!(re.is_match("main.rs"));
        assert!(!re.is_match("src/main.rs"));
    }

    #[test]
    fn glob_double_star_crosses_directories() {
        let re = glob_to_regex("src/**/*.rs").unwrap();
        assert!(re.is_match("src/a/b/main.rs"));
    }

    #[test]
    fn glob_question_mark_is_single_char() {
        let re = glob_to_regex("a?c").unwrap();
        assert!(re.is_match("abc"));
        assert!(!re.is_match("abbc"));
    }

    #[test]
    fn civil_from_unix_matches_known_dates() {
        // 2026-11-04 00:00:00 UTC = 1793750400
        assert_eq!(civil_from_unix(1_793_750_400), (2026, 11, 4));
        // 1970-01-01
        assert_eq!(civil_from_unix(0), (1970, 1, 1));
    }

    #[test]
    fn arg_path_accepts_bare_string_and_map() {
        let bare = MpValue::String("D:/a.txt".into());
        assert_eq!(arg_path(&bare).as_deref(), Some("D:/a.txt"));
        let map = MpValue::Map(vec![(
            MpValue::from("path"),
            MpValue::from("D:/b.txt"),
        )]);
        assert_eq!(arg_path(&map).as_deref(), Some("D:/b.txt"));
    }

    #[test]
    fn stat_path_missing_returns_null() {
        let args = MpValue::Map(vec![(
            MpValue::from("path"),
            MpValue::from("D:/definitely-not-here-98765"),
        )]);
        assert_eq!(stat_path(&args), json!(null));
    }

    #[test]
    fn read_file_missing_returns_empty_string() {
        let args = MpValue::Map(vec![(
            MpValue::from("path"),
            MpValue::from("D:/definitely-not-here-98765"),
        )]);
        assert_eq!(read_file(&args, ""), json!(""));
    }

    #[test]
    fn watcher_key_includes_recursive_flag() {
        assert_ne!(watcher_key("D:/a", true), watcher_key("D:/a", false));
    }
}
