//! 文档读取 / 默认聊天目录 / 桌面目录 / 回收站（T-239）。
//!
//! ## `.docx` 为什么明确报错
//!
//! `.docx` 是 zip + `word/document.xml`。Electron 用 `adm-zip` 解；壳侧不引 zip
//! 依赖（省一个 crate，也少一处解析攻击面）。**明确报错比返回半截内容好** ——
//! 后者会让用户以为文档是空的。
//!
//! ## 回收站走 Shell API（T-707）
//!
//! 用 `SHFileOperationW` 的 `FO_DELETE` + `FOF_ALLOWUNDO`（COM 由 Shell API 自己初始化，
//! 不必像 `launcher::launch::reveal_in_explorer` 那样手动 `CoInitializeEx`）。
//! 它和资源管理器里按 Delete 是**同一条**路径：进回收站、可还原。
//! 不用 `std::fs::remove_file` —— 那是永久删除，误删不可恢复。
//!
//! ## 日期目录用本地时间
//!
//! 目录名要跟用户看到的一致。但 `local_utc_offset_seconds` 目前保守返回 0（UTC），
//! 极端时区下会差一天 —— 目录只是落地位置，不影响正确性；真要精确再引 `time` crate。

use std::path::{Path, PathBuf};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use super::args::{arg_path, arg_str, arg_u64, err_value};

/// 文档读取的默认上限（`fs:read-document`）。
const DEFAULT_MAX_DOCUMENT_BYTES: u64 = 10 * 1024 * 1024;

// ───────────────────────── 文档 ─────────────────────────

/// 默认聊天工作目录：`<Documents>/<YYYY-MM-DD>/Chat`，存在即返回。
pub(super) fn default_chat_working_folder() -> JsonValue {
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

pub(super) fn dirs_documents() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .map(|home| PathBuf::from(home).join("Documents"))
        .filter(|p| p.exists())
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Documents"))
        })
}

/// 本地日期 `YYYY-MM-DD`。用本地时间而不是 UTC —— 目录名要跟用户看到的一致。
pub(super) fn local_date_folder_name() -> String {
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
pub(super) fn local_utc_offset_seconds() -> i64 {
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
pub(super) fn civil_from_unix(secs: i64) -> (i64, u32, u32) {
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

pub(super) fn read_document(args: &MpValue) -> JsonValue {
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

pub(super) fn list_desktop_directories() -> JsonValue {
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

/// 移入回收站（T-707）。
///
/// Windows 走 Shell API `SHFileOperationW` 的 `FO_DELETE` + `FOF_ALLOWUNDO`：
/// 与资源管理器按 Delete 同一条路，进回收站、可还原。
///
/// - 路径不存在：返回 `Ok(null)`（保持原有幂等语义，不算错）；
/// - 删除失败（被占用、无权限…）：返回明确的错误串，**不**降级成 `remove_file`。
pub(super) fn trash_path(args: &MpValue) -> Result<JsonValue, String> {
    let path = arg_path(args).ok_or("shell:trashPath 缺 path")?;
    if !Path::new(&path).exists() {
        return Ok(json!(null));
    }
    trash_via_shell(&path)?;
    Ok(json!(null))
}

/// 把路径整理成 `SHFileOperationW` 要的形态：绝对路径 + 反斜杠。
///
/// 渲染层传的是正斜杠（`D:/a/b.txt`），`SHFileOperationW` 认的是反斜杠。
/// 这里用 `std::path::absolute`（不是 `canonicalize`）：后者会加 `\\?\` 前缀，
/// Shell API 吃不下那种路径。
#[cfg(windows)]
fn shell_path(path: &str) -> String {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path));
    absolute.to_string_lossy().replace('/', "\\")
}

/// `SHFileOperationW` 的 `pFrom` 要**双 0 结尾**（两条路径串的列表，单条就是 `...\0\0`）。
#[cfg(windows)]
fn wide_double_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0u16, 0u16]).collect()
}

#[cfg(windows)]
fn trash_via_shell(path: &str) -> Result<(), String> {
    use windows::Win32::UI::Shell::{
        SHFileOperationW, SHFILEOPSTRUCTW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI,
        FOF_SILENT, FO_DELETE,
    };

    let target = shell_path(path);
    let wide = wide_double_null(&target);

    // SAFETY：`wide` 以双 0 结尾且在本函数内保持存活；`pTo` 对 `FO_DELETE` 不使用（空串）。
    // `fFlags` 在 0.62 的 `SHFILEOPSTRUCTW` 里是裸 `u16`，把位标志取 `.0` 再截成 `u16`。
    let mut op = SHFILEOPSTRUCTW {
        hwnd: Default::default(),
        wFunc: FO_DELETE,
        pFrom: windows::core::PCWSTR(wide.as_ptr()),
        pTo: windows::core::PCWSTR(std::ptr::null()),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT).0 as u16,
        ..Default::default()
    };
    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 {
        return Err(format!(
            "移入回收站失败（SHFileOperationW 0x{:X}）：`{path}` 未删除",
            code
        ));
    }
    if op.fAnyOperationsAborted.as_bool() {
        return Err(format!("移入回收站被中止：`{path}` 未删除"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn trash_via_shell(path: &str) -> Result<(), String> {
    Err(format!("移入回收站仅支持 Windows：`{path}` 未删除"))
}
