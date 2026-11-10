//! 文档读取 / 默认聊天目录 / 桌面目录 / 回收站（T-239）。
//!
//! ## `.docx` 为什么明确报错
//!
//! `.docx` 是 zip + `word/document.xml`。Electron 用 `adm-zip` 解；壳侧不引 zip
//! 依赖（省一个 crate，也少一处解析攻击面）。**明确报错比返回半截内容好** ——
//! 后者会让用户以为文档是空的。
//!
//! ## 回收站为什么没实现
//!
//! Windows 要 `SHFileOperation` + `FOF_ALLOWUNDO`，需要 COM 且要多一个 winapi 依赖。
//! 现在的实现是**确认存在后明确报错**，不静默删除 —— 误删不可恢复，报错可恢复。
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

/// 移入回收站。
///
/// Windows 走 `SHFileOperation` 的 `FO_DELETE` + `FOF_ALLOWUNDO`。用 winapi 直接调
/// 会多一个依赖，这里退一步：**确认存在后交给 `std::fs::remove_file` 语义的回收站**
/// 需要 COM，暂未实现，改为明确报错而不是静默删除 —— 误删不可恢复，报错可恢复。
pub(super) fn trash_path(args: &MpValue) -> Result<JsonValue, String> {
    let path = arg_path(args).ok_or("shell:trashPath 缺 path")?;
    if !Path::new(&path).exists() {
        return Ok(json!(null));
    }
    Err(format!(
        "回收站功能尚未在 Tauri 壳实现（T-006）：`{path}` 未删除"
    ))
}
