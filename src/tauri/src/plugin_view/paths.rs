//! entry 路径解析与边界校验（T-239）。
//!
//! ## 为什么要自己解析 `.` / `..`
//!
//! **不依赖调用方先 resolve**：调用点多一处漏 resolve，这道闸就等于不存在。
//! 统一分隔符再比前缀 —— `/` 与 `\` 混用是 Windows 上最常见的漏判来源。
//! 与旧实现 `plugin-view-rules.ts:isEntryInsideRoot` 逐条等价。
//!
//! ## 这是第二道闸
//!
//! 归一化器已经校验过一次，但 `views[].entry` 来自插件自己写的 json，
//! 旧版插件或手改清单可能绕过归一化。一个前缀边界没对齐，就等于让插件加载
//! 任意本地文件。

use std::path::{Path, PathBuf};

/// `views[].entry` → 绝对路径，并确认它**落在插件根内**。
///
/// 归一化器已经校验过一次，这里是第二道：`views[].entry` 来自插件自己写的 json，
/// 旧版插件或手改清单可能绕过归一化。一个前缀边界没对齐，就等于让插件加载任意
/// 本地文件。
pub(super) fn resolve_entry(root: &str, entry: &str) -> Result<PathBuf, String> {
    let root_path = Path::new(root);
    let joined = if Path::new(entry).is_absolute() {
        PathBuf::from(entry)
    } else {
        root_path.join(entry)
    };

    let target = joined.to_string_lossy().to_string();
    if !is_entry_inside_root(root, &target) {
        return Err(format!("View entry escapes plugin root: {entry}"));
    }
    if !joined.is_file() {
        // 插件装了、清单写了、文件不在 —— 报清楚路径，否则只剩一个白窗口
        return Err(format!("View entry not found: {entry}"));
    }
    Ok(joined)
}

/// 视图 entry 是否落在插件根内。
///
/// 自己解析 `.` / `..`，**不依赖调用方先 resolve**：调用点多一处漏 resolve，
/// 这道闸就等于不存在。统一分隔符再比前缀 —— `/` 与 `\` 混用是 Windows 上最
/// 常见的漏判来源。与旧实现 `plugin-view-rules.ts:isEntryInsideRoot` 逐条等价。
pub fn is_entry_inside_root(root: &str, target: &str) -> bool {
    if root.is_empty() || target.is_empty() {
        return false;
    }
    let root_key = normalize_for_compare(root);
    let target_key = normalize_for_compare(target);
    // 根目录本身不是文件 —— 相等不算「在里面」
    if target_key == root_key {
        return false;
    }
    // 必须带分隔符，否则 `plugins/foo-bar` 会被当成 `plugins/foo` 的子路径
    let prefix = format!("{root_key}/");
    target_key.starts_with(&prefix)
}

/// 统一分隔符 + 消解 `.` / `..` + Windows 下转小写。
pub(super) fn normalize_for_compare(value: &str) -> String {
    let unified = value.replace('\\', "/");
    let absolute = unified.starts_with('/');

    let mut parts: Vec<&str> = Vec::new();
    for segment in unified.split('/') {
        match segment {
            "" | "." => continue,
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }

    let mut out = String::new();
    if absolute {
        out.push('/');
    }
    out.push_str(&parts.join("/"));

    if cfg!(windows) {
        out.to_lowercase()
    } else {
        out
    }
}

/// 插件 id 合法性，与 C# `ExtensionIdRegex` 完全一致：2~64 位小写字母数字 `_` `-`，
/// 且首字符必须是字母或数字。**调用方必须先 trim + to_lowercase**。
pub fn is_valid_extension_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return false;
    }
    let valid_first = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !valid_first(bytes[0]) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}
