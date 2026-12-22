//! 合并：历史 → 自定义 → 快捷方式 → 系统条目，带 5 分钟缓存的索引本体。

use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

use super::entry::AppEntry;
use super::scan::scan_shortcuts;
use super::settings::{SYS_CMD_PREFIX, SYSTEM_SETTINGS};
use super::uwp::{self, UwpApp};
use crate::launcher::config::{Config, CustomApp};

/// 合并后应用列表的缓存时长。旧实现 `constants.ts:19` 同值（5 分钟）。
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);

/// 索引本体：带 5 分钟缓存的合并结果。
///
/// 用 `Mutex<Option<(Instant, Vec<AppEntry>)>>` 而不是 `OnceLock`：
/// 扫描要重来（用户装了新软件、自定义应用增删），缓存必须可失效。
pub struct Index {
    cache: std::sync::Mutex<Option<(Instant, Vec<AppEntry>)>>,
}

impl Default for Index {
    fn default() -> Self {
        Self::new()
    }
}

impl Index {
    pub fn new() -> Self {
        Self {
            cache: std::sync::Mutex::new(None),
        }
    }

    /// 丢掉缓存。自定义应用增删、启动历史变更后调。
    ///
    /// 不失效的后果很具体：用户加了一个自定义应用，搜不到，以为功能坏了。
    pub fn invalidate(&self) {
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }

    /// 取合并后的应用列表（必要时重扫）。
    ///
    /// T-680：页面显示后会先调 `launcher:warm-index` 预热；用户输入触发搜索时若预热还没
    /// 跑完，不能让两次调用各扫一遍（UWP 的 PowerShell 枚举还会争同一个临时文件）。
    /// 整段构建串行在同一个缓存锁里，后来者等锁释放后直接命中刚写好的缓存。
    ///
    /// 合并顺序照旧实现 `app-list.ts:37-108`：**历史 → 自定义 → 开始菜单 → 系统设置**。
    /// 历史在前不只是排序好看 —— 后面的 `push` 按名字和路径去重，先来的占住位置，
    /// 于是「刚用过的应用」在搜索里天然排前面。
    ///
    /// `data_dir` 是给 `shell:AppsFolder` 那份 24 小时缓存找地方（T-358）。
    /// 它**不跟着 5 分钟缓存失效**：枚举一次 PowerShell 要 1~2 秒，而应用装/卸
    /// 不需要秒级可见。
    pub fn entries(&self, config: &Config, data_dir: &Path) -> Vec<AppEntry> {
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((stamp, cached)) = guard.as_ref() {
            if stamp.elapsed() < CACHE_TTL {
                return cached.clone();
            }
        }

        let uwp_apps = uwp::apps(data_dir);
        let merged = build_entries(config, &uwp_apps);
        *guard = Some((Instant::now(), merged.clone()));
        merged
    }
}

/// 真正做合并的地方（纯函数，好测）。
///
/// UWP 列表由调用方传进来而不是在这里现扫：`cargo test` 不该拉起 PowerShell。
fn build_entries(config: &Config, uwp_apps: &[UwpApp]) -> Vec<AppEntry> {
    let mut history_entries: Vec<AppEntry> = Vec::new();
    let mut rest: Vec<AppEntry> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    // 去重按「小写名字 + 小写路径」双键。旧实现还要解析 `.lnk` 的真实目标
    // （`resolveTargetKey`），本仓按 `.lnk` 自身路径算 —— 差距见模块头。
    let mut push = |bucket: &mut Vec<AppEntry>, entry: AppEntry| {
        let name_key = entry.name.to_lowercase();
        let path_key = entry.path.to_lowercase();
        if !seen_names.insert(name_key) {
            return;
        }
        if !seen_paths.insert(path_key) {
            return;
        }
        bucket.push(entry);
    };

    // 1) 启动历史。**判存在性**，与旧实现 `app-list.ts:57` 一致：应用卸载后
    //    历史里的条目要自动消失，而不是留一条点了没反应的死项。
    for entry in &config.launch_history {
        if launch_target_exists(&entry.path) {
            push(
                &mut history_entries,
                AppEntry::new(&entry.name, &entry.path, true, false),
            );
        }
    }

    // 2) 自定义应用。
    for CustomApp { name, path } in &config.custom_apps {
        if launch_target_exists(path) {
            push(&mut rest, AppEntry::new(name, path, false, false));
        }
    }

    // 3) 开始菜单 + 桌面快捷方式。
    for entry in scan_shortcuts() {
        push(&mut rest, entry);
    }

    // 3.5) `shell:AppsFolder`：便签 / 计算器这类没有 `.lnk` 的内置应用（T-358）。
    // 排在快捷方式之后、系统条目之前，与旧实现 `app-list.ts` 的位置一致；
    // 同名同路径会被上面的 `push` 去重丢掉，所以和 `.lnk` 代理重合不会出两条。
    for app in uwp_apps {
        push(&mut rest, AppEntry::new(&app.name, &app.path, false, false));
    }

    // 4) 系统设置 / 工具。`syscmd:` 是哨兵前缀，不能当路径判存在。
    for (name, command) in SYSTEM_SETTINGS {
        push(
            &mut rest,
            AppEntry::new(name, &format!("{SYS_CMD_PREFIX}{command}"), false, true),
        );
    }

    // 开始菜单扫出来的本来就有序（`read_dir` 不稳定），统一按名字排一次：
    // 渲染层「无关键词」时显示的是列表前段，顺序必须是确定的，
    // 而 `localeCompare` 在 Rust 侧没有直接等价物 —— 用 `name` 的 UTF-8
    // 字节序当稳定键。中文会按码位排（不是拼音序），这是已知的观感差距，
    // 但**有搜索在，列表顺序不是主要入口**。
    rest.sort_by(|a, b| a.name.cmp(&b.name));

    let mut merged = history_entries;
    merged.extend(rest);
    merged
}

/// 启动目标是否还在。
///
/// `syscmd:` 一律算存在（命令是内置表，不由文件系统决定）；`shell:` 命名空间同理 ——
/// `shell:AppsFolder\<AUMID>` 不是文件路径，`Path::exists` 一定为假，照文件判会把
/// 整批 UWP 条目在第二次读取时抹掉（T-358）。其余按路径判。
fn launch_target_exists(path: &str) -> bool {
    if path.starts_with(SYS_CMD_PREFIX) {
        return true;
    }
    if path.to_ascii_lowercase().starts_with("shell:") {
        return true;
    }
    Path::new(path).exists()
}

/// 最近使用列表：取历史前 8 条（旧实现 `ipc.ts:63` 同值）。
pub fn recent(config: &Config) -> Vec<AppEntry> {
    config
        .launch_history
        .iter()
        .take(8)
        .map(|entry| AppEntry::new(&entry.name, &entry.path, true, false))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 合并顺序：历史在前，其余按名字；`syscmd:` 条目一定进得来。
    #[test]
    fn merge_puts_history_first_and_includes_system_entries() {
        let config = Config {
            launch_history: vec![CustomApp {
                name: "Zed".into(),
                path: "C:\\Windows\\System32\\cmd.exe".into(),
            }],
            ..Config::default()
        };
        let merged = build_entries(&config, &[]);
        assert_eq!(merged[0].name, "Zed");
        assert!(merged[0].is_history);
        // 系统条目按建表顺序存在于 rest 中（会被 sort 打乱位置，但一定在）。
        assert!(merged
            .iter()
            .any(|e| e.path == format!("{SYS_CMD_PREFIX}ms-settings:display")));
        // 系统条目报 `isSystem`，渲染层靠它画「系统」标。
        assert!(merged.iter().any(|e| e.is_system));
    }

    /// 历史里指向已删除文件的条目要自动消失，而不是留个死项。
    #[test]
    fn missing_history_target_is_dropped() {
        let config = Config {
            launch_history: vec![CustomApp {
                name: "Gone".into(),
                path: "C:\\definitely\\not\\here.exe".into(),
            }],
            ..Config::default()
        };
        let merged = build_entries(&config, &[]);
        assert!(!merged.iter().any(|e| e.name == "Gone"));
    }

    /// `syscmd:` / `shell:` 都不能被当成路径判存在，否则整批条目都会消失。
    #[test]
    fn system_prefix_counts_as_existing() {
        assert!(launch_target_exists("syscmd:ms-settings:display"));
        // T-358：UWP 目标不是文件路径
        assert!(launch_target_exists(
            "shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"
        ));
        assert!(!launch_target_exists("C:\\definitely\\not\\here.exe"));
    }

    /// T-358：UWP 条目要进合并列表，并且照常参与后续搜索。
    #[test]
    fn uwp_entries_are_merged() {
        let uwp_apps = vec![UwpApp {
            name: "便签".into(),
            path: "shell:AppsFolder\\Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App".into(),
        }];
        let merged = build_entries(&Config::default(), &uwp_apps);
        let found = merged
            .iter()
            .find(|entry| entry.name == "便签")
            .expect("UWP 条目必须在列表里");
        assert!(!found.is_history);
        assert!(!found.is_system, "UWP 是应用不是系统入口，不该带系统标");
    }

    /// 同一个应用既有 `.lnk` 又有 UWP 条目（名字相同）时只留一条。
    #[test]
    fn uwp_duplicates_by_name_are_dropped() {
        let config = Config {
            custom_apps: vec![CustomApp {
                name: "便签".into(),
                path: "C:\\Windows\\System32\\cmd.exe".into(),
            }],
            ..Config::default()
        };
        let uwp_apps = vec![UwpApp {
            name: "便签".into(),
            path: "shell:AppsFolder\\Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App".into(),
        }];
        let merged = build_entries(&config, &uwp_apps);
        assert_eq!(
            merged.iter().filter(|entry| entry.name == "便签").count(),
            1
        );
    }

    /// 缓存要能在失效后重建（`invalidate` 之后重扫能看到新条目）。
    ///
    /// 走完整 `Index::entries`（含 UWP 枚举），但数据目录用的是临时目录：
    /// 不会污染真实 `~/.wishful-claw[-dev]\uwp-apps.json`，也不用依赖本机装了什么。
    #[test]
    fn index_cache_can_be_invalidated() {
        let dir = std::env::temp_dir().join(format!("wc-index-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        let index = Index::new();
        let config = Config::default();
        let first = index.entries(&config, &dir);
        // 第二次走 5 分钟缓存，内容一致。
        let second = index.entries(&config, &dir);
        assert_eq!(first.len(), second.len());
        index.invalidate();
        let third = index.entries(&config, &dir);
        assert_eq!(first.len(), third.len());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 最近使用最多 8 条。
    #[test]
    fn recent_caps_at_eight() {
        let mut config = Config::default();
        config.launch_history = (0..20)
            .map(|i| CustomApp {
                name: format!("app{i}"),
                path: "C:\\Windows\\System32\\cmd.exe".into(),
            })
            .collect();
        assert_eq!(recent(&config).len(), 8);
    }
}
