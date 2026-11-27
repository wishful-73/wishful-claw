//! 快捷方式扫描：开始菜单 / 桌面 `.lnk`，含跳过规则与去重。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use super::entry::AppEntry;

/// 递归开始菜单时跳过的文件夹名（SDK / 样例 / 文档噪声，不是可启动应用）。
/// 与旧实现 `constants.ts:10` 逐项一致。
const SKIP_FOLDERS: &[&str] = &[
    "sdk", "doc", "docs", "samples", "sample", "examples", "example", "demos", "demo",
    "documentation",
];

/// 辅助性而非可启动的条目（卸载器、帮助 / readme / license 链接）。
/// 与旧实现 `constants.ts:13` 同一个正则的语义（旧实现用 `RegExp`，这里是手写判断，
/// 见 [`is_skipped_name`] —— 为了不引 `regex` crate 就为这一条规则）。
const SKIP_NAME_WORDS: &[&str] = &[
    "uninstall", "卸载", "website", "网站", "帮助", "help", "readme", "read me", "文档",
    "manual", "license", "documentation",
];

/// 这个条目名该不该跳过。对应旧实现 `SKIP_NAME_PATTERN`。
///
/// 手写而不是引 `regex`：规则就是「任意位置包含这些词」+「以 uninstall/卸载 开头」，
/// 一条 `regex` 依赖（以及它编进二进制的几百 KB）换不来什么。
fn is_skipped_name(name: &str) -> bool {
    let lowered = name.to_lowercase();
    if lowered.starts_with("uninstall") || lowered.ends_with("卸载") {
        return true;
    }
    SKIP_NAME_WORDS
        .iter()
        .any(|word| lowered.contains(word))
}

/// 扫一个目录里的 `.lnk`。
///
/// `recursive` 为 `false` 时只看一层（桌面用，旧实现 `app-scan.ts:36` 同口径：
/// 桌面上的文件夹不进）。
fn walk_lnk(
    dir: &Path,
    results: &mut Vec<AppEntry>,
    seen_names: &mut HashSet<String>,
    recursive: bool,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        // 目录不存在 / 无权限都是正常的（Public Desktop 在某些精简系统上没有）。
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            if !recursive {
                continue;
            }
            let folder = entry.file_name().to_string_lossy().to_lowercase();
            if SKIP_FOLDERS.iter().any(|skip| *skip == folder) {
                continue;
            }
            walk_lnk(&path, results, seen_names, recursive);
            continue;
        }
        let Some(file_name) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        if !file_name.to_lowercase().ends_with(".lnk") {
            continue;
        }
        let name = file_name[..file_name.len() - 4].to_string();
        if is_skipped_name(&name) {
            continue;
        }
        // 同名去重按**小写名字**，与旧实现 `app-scan.ts:71` 一致：先扫到的赢，
        // 而开始菜单（用户）排在全局之前，等于用户自己的快捷方式优先。
        if !seen_names.insert(name.to_lowercase()) {
            continue;
        }
        results.push(AppEntry::new(&name, &path.to_string_lossy(), false, false));
    }
}

/// 开始菜单的两处 + 桌面的两处。与旧实现 `app-scan.ts:19-25` 同口径。
///
/// 用户目录用 `USERPROFILE` 而不是 `%APPDATA%`：后者在某些被重定向的环境变量
/// 组合下可能指向别处，而 `USERPROFILE` 是壳自己启动流程里已经在用的那个
/// （见 `bridge.rs::home_dir_string`）。
fn shortcut_roots() -> Vec<(PathBuf, bool)> {
    let mut roots = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let home = PathBuf::from(home);
        roots.push((
            home.join("AppData")
                .join("Roaming")
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs"),
            true,
        ));
        roots.push((home.join("Desktop"), false));
    }
    roots.push((
        PathBuf::from("C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs"),
        true,
    ));
    roots.push((PathBuf::from("C:\\Users\\Public\\Desktop"), false));
    roots
}

/// 扫全部快捷方式。
pub fn scan_shortcuts() -> Vec<AppEntry> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    for (dir, recursive) in shortcut_roots() {
        if !dir.exists() {
            continue;
        }
        walk_lnk(&dir, &mut results, &mut seen, recursive);
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 卸载器 / 帮助文档一类不进索引。
    #[test]
    fn helper_only_entries_are_skipped() {
        assert!(is_skipped_name("Uninstall Foo"));
        assert!(is_skipped_name("Foo 卸载"));
        assert!(is_skipped_name("README"));
        assert!(is_skipped_name("帮助文档"));
        assert!(!is_skipped_name("Visual Studio Code"));
        assert!(!is_skipped_name("微信"));
    }

    /// 四个根目录：用户开始菜单 / 用户桌面 / 全局开始菜单 / 公共桌面。
    #[test]
    fn shortcut_roots_cover_four_locations() {
        let roots = shortcut_roots();
        assert_eq!(roots.len(), 4);
        // 开始菜单递归、桌面只看一层。
        assert_eq!(
            roots.iter().filter(|(_, recursive)| *recursive).count(),
            2,
            "开始菜单两处应递归"
        );
    }
}
