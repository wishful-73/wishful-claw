//! glob / grep / 文件名检索 + 受限遍历（T-239）。
//!
//! ## glob 的两条规则（顺序不能反）
//!
//! `**` 跨目录、`*` 不跨、`?` 单字符。**先替换 `**` 再替换 `*`** ——
//! 反了之后 `**` 会被 `*` 那一步吃掉一半，`src/**/*.rs` 匹配不到深层文件。
//!
//! ## grep 的大小写陷阱
//!
//! Electron 用 `new RegExp(pattern, 'i')`，即大小写不敏感。而 regex-lite
//! **不支持内联标志 `(?i)`**，写成 `(?i)…` 直接编译失败（试过，别踩）。
//! 只能走 `RegexBuilder::case_insensitive(true)`。
//!
//! ## 遍历的边界
//!
//! 跳过隐藏项和 `node_modules`（与 Electron `fs-handlers.ts:231` 一致）。
//! `limit` 是**结果数**上限而不是访问数上限 —— 达到即停，避免在大仓库里扫穿磁盘。
//! 子项排序是为了结果稳定：文件系统返回顺序不保证一致，排查时会误以为「每次结果都变」。

use std::path::{Path, PathBuf};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use super::args::{arg_str, arg_u64};

/// 把 glob 模式转成正则。照抄 Electron `fs-handlers.ts:217` 的规则：
/// `**` 跨目录、`*` 不跨、`?` 单字符。先替换 `**` 再替换 `*`，顺序不能反。
pub(super) fn glob_to_regex(pattern: &str) -> Result<regex_lite::Regex, String> {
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

pub(super) fn glob(args: &MpValue) -> JsonValue {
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

pub(super) fn grep(args: &MpValue) -> JsonValue {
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

pub(super) fn search_files(args: &MpValue) -> Result<JsonValue, String> {
    let Some(query) = arg_str(args, "query") else {
        return Err("fs:search-files 缺 query".to_string());
    };
    let root = arg_str(args, "path")
        .or_else(|| std::env::current_dir().ok().map(|p| p.to_string_lossy().to_string()))
        .unwrap_or_default();
    let needle = query.to_lowercase();

    // ## 预算为什么有两套（T-577）
    //
    // 旧实现只有一套：`walk(..., limit=200)`，而 `walk` 的 limit 是**访问条目数**——
    // 目录也算、命中不算。于是遍历器根本不知道有没有找到东西：前 200 条永远是
    // 字母序靠前的浅层条目，目标文件排在后面就一条都碰不到。
    //
    // 老大报「只能搜第一层」，实际是**字母序靠前的那几棵子树**吃干了预算。本机实测：
    // `docs` 下两个中文文件分别排在第 773 / 第 921 个条目，永远走不到。
    //
    // 所以拆成两套：
    //   - `hits`  —— 调用方要的条数（前端文件树传 100、输入框 @ 传 20）；
    //   - `visit` —— 防病态大仓库扫穿的兜底，按条目量级取（`src` 实测 1.5 万条）。
    // 命中满额立刻停；`walk` 自己的语义一个字没改（`glob` / `grep` 依赖它）。
    let hits = arg_u64(args, "limit")
        .map(|value| value.clamp(1, 500) as usize)
        .unwrap_or(100);
    const VISIT_BUDGET: usize = 20_000;

    let mut results: Vec<JsonValue> = Vec::new();
    walk(&PathBuf::from(&root), 0, 5, VISIT_BUDGET, &mut |path, is_dir| {
        if results.len() >= hits {
            return;
        }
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
pub(super) fn walk(
    root: &Path,
    depth: usize,
    max_depth: usize,
    limit: usize,
    visit: &mut dyn FnMut(&Path, bool),
) {
    let mut count = 0usize;
    walk_inner(root, depth, max_depth, limit, &mut count, visit);
}

pub(super) fn walk_inner(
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
