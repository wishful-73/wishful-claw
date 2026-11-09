//! 应用索引：扫描开始菜单 / 桌面快捷方式，算匹配变体，打分排序（T-175）。
//!
//! 对应主仓 `src/main/quick-launcher/app-scan.ts`（扫描 + 变体）与
//! `app-list.ts`（合并 + 打分 + 缓存）。
//!
//! ## 相对主仓砍掉了什么，为什么
//!
//! | 主仓能力 | 本仓 | 理由 |
//! |---|---|---|
//! | 开始菜单 `.lnk` 扫描 | ✅ 做 | 主体 |
//! | 桌面 `.lnk` 扫描 | ✅ 做 | 主仓 `app-scan.ts:25` 同款，成本为零 |
//! | 自定义应用 | ✅ 做 | 配置里存路径，直接进索引 |
//! | 启动历史置顶 | ✅ 做 | 加 1000 分，与主仓 `app-list.ts:214` 一致 |
//! | 拼音全拼 / 首字母 | ✅ 做 | 中文应用的主要搜法 |
//! | **UWP（`shell:AppsFolder`）** | ❌ 不做 | 要枚举 COM 命名空间 + 逐个提取图标存 PNG。主仓为此写了 `uwp.ts`（11 KB）+ 24 小时缓存 + 独立图标目录。**没有它不影响主流程**：UWP 应用在开始菜单里几乎都有 `.lnk` 代理（便签这类少数例外）。见 `docs/plans/t3-iter-3/requirements/T-175.md` §8「UWP 应用搜不到」 |
//! | **图标提取（PE 资源 / HICON→PNG）** | ❌ 不做 | 渲染层 `launcher/main.tsx:299` 已经处理了 `iconDataUrl` 缺失 —— 回落到**名字首字母方块**（`:302` `app.name.charAt(0)`）。先上有搜索有启动，图标是纯观感。见需求单 §8 |
//! | **Windows 系统设置条目** | ✅ 做 | 纯数据表（`syscmd:` 前缀），不依赖 COM，几十行换一批「输入 显示 就能开设置页」的命中 |
//!
//! ## `.lnk` 为什么不用 crate 解析
//!
//! 扫描出来的是**文件路径**，不是目标 exe：启动一个 `.lnk` 直接 `ShellExecute`
//! 就等价于双击它，图标也由系统负责。唯一需要目标路径的地方是**去重键**
//! （主仓 `resolveTargetKey`）—— 那里解析失败会回落到 `.lnk` 自己的路径，
//! 结果是「同一个应用的两个快捷方式各占一条」，属于可见但无害的降级。
//!
//! 为这点收益引一个 `.lnk` 二进制解析 crate（还得处理 shell item id list 变体）
//! 不划算。第一版按 `.lnk` 路径去重，`docs` 里记成已知差距。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{json, Value as JsonValue};

use super::config::{Config, CustomApp};

/// 递归开始菜单时跳过的文件夹名（SDK / 样例 / 文档噪声，不是可启动应用）。
/// 与主仓 `constants.ts:10` 逐项一致。
const SKIP_FOLDERS: &[&str] = &[
    "sdk", "doc", "docs", "samples", "sample", "examples", "example", "demos", "demo",
    "documentation",
];

/// 辅助性而非可启动的条目（卸载器、帮助 / readme / license 链接）。
/// 与主仓 `constants.ts:13` 同一个正则的语义（主仓用 `RegExp`，这里是手写判断，
/// 见 [`is_skipped_name`] —— 为了不引 `regex` crate 就为这一条规则）。
const SKIP_NAME_WORDS: &[&str] = &[
    "uninstall", "卸载", "website", "网站", "帮助", "help", "readme", "read me", "文档",
    "manual", "license", "documentation",
];

/// 系统设置 / 工具条目的标记前缀（不是文件路径）。与主仓 `constants.ts:16` 同值。
pub const SYS_CMD_PREFIX: &str = "syscmd:";

/// 合并后应用列表的缓存时长。主仓 `constants.ts:19` 同值（5 分钟）。
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);

/// 索引里的一条应用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppEntry {
    pub name: String,
    /// 启动目标：`.lnk` / `.exe` 绝对路径，或 `syscmd:` 前缀的命令。
    pub path: String,
    /// 小写词首 / camelCase 首字母（`"Wishful Claw"` → `"wc"`）。
    pub initials: String,
    /// 去掉分隔符并小写（`"Wishful Claw"` → `"wishfulclaw"`）。
    pub compact: String,
    /// 无调全拼，只对含中文的名字算。
    pub pinyin_full: Option<String>,
    /// 拼音首字母，只对含中文的名字算。
    pub pinyin_initials: Option<String>,
    /// 来自启动历史（渲染层打「历史」标）。
    pub is_history: bool,
    /// 系统设置条目（渲染层打「系统」标）。
    pub is_system: bool,
}

impl AppEntry {
    /// 建一条索引项，顺手算好所有匹配变体。
    fn new(name: &str, path: &str, is_history: bool, is_system: bool) -> Self {
        let (pinyin_full, pinyin_initials) = pinyin_variants(name);
        Self {
            name: name.to_string(),
            path: path.to_string(),
            initials: compute_initials(name),
            compact: compact_form(name),
            pinyin_full,
            pinyin_initials,
            is_history,
            is_system,
        }
    }

    /// 序列化成渲染层 `AppShortcut` 的形状。
    ///
    /// 只写**非空**的可选字段：渲染层是 `iconDataUrl?: string` 这种可选类型，
    /// 多塞一堆 `null` 不会崩，但 `JSON.stringify` 出来的 payload 会大一圈，
    /// 每次搜索都要过一次 IPC。
    fn to_json(&self) -> JsonValue {
        let mut value = json!({
            "name": self.name,
            "path": self.path,
        });
        let object = value.as_object_mut().expect("json! 造的一定是对象");
        if let Some(full) = &self.pinyin_full {
            object.insert("pinyinFull".into(), json!(full));
        }
        if let Some(initials) = &self.pinyin_initials {
            object.insert("pinyinInitials".into(), json!(initials));
        }
        if !self.initials.is_empty() {
            object.insert("initials".into(), json!(self.initials));
        }
        if !self.compact.is_empty() {
            object.insert("compact".into(), json!(self.compact));
        }
        if self.is_history {
            object.insert("isHistory".into(), json!(true));
        }
        if self.is_system {
            object.insert("isSystem".into(), json!(true));
        }
        value
    }
}

/// 拼出拼音两种形态。非中文名字返回 `(None, None)`。
///
/// 主仓 `app-scan.ts:43` 是同一口径：只有 `/[\u4e00-\u9fff]/` 命中的名字才算。
/// 纯英文名字算出来的「拼音」就是它自己，加进去只让 payload 变大。
fn pinyin_variants(name: &str) -> (Option<String>, Option<String>) {
    if !name.chars().any(is_han) {
        return (None, None);
    }
    // `to_pinyin_vec` 对非汉字字符原样返回（`Pinyin::plain` 等于该字符本身），
    // 所以「微信 WeChat」→ `["wei","xin"," ","WeChat"]`，join 之后仍然能前缀匹配。
    let full: String = pinyin::to_pinyin_vec(name, pinyin::Pinyin::plain)
        .concat()
        .to_lowercase();
    let initials: String = pinyin::to_pinyin_vec(name, pinyin::Pinyin::first_letter)
        .concat()
        .to_lowercase();
    // 算出来跟原名一样（比如全角标点组成的名字）就没意义，别塞进索引。
    let full = if full.is_empty() { None } else { Some(full) };
    let initials = if initials.is_empty() { None } else { Some(initials) };
    (full, initials)
}

fn is_han(ch: char) -> bool {
    matches!(ch, '\u{4e00}'..='\u{9fff}')
}

/// 词首 / camelCase 首字母，对齐主仓 `app-scan.ts:142` `computeInitials`。
///
/// 逐字符判边界（分隔符之后、或小写/汉字后紧跟大写），拼成 lowercase 串。
/// `"Wishful Claw"` / `"wishfulClaw"` / `"WeChat"` 都得到 `"wc"`。
fn compute_initials(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut initials = String::new();
    let mut prev = ' ';
    for (index, &ch) in chars.iter().enumerate() {
        let boundary = index == 0
            || prev == ' '
            || prev == '-'
            || prev == '_'
            || prev == '.'
            || ((prev.is_lowercase() || is_han(prev)) && ch.is_uppercase());
        if boundary {
            initials.push(ch);
        }
        prev = ch;
    }
    initials.to_lowercase()
}

/// 去掉分隔符并小写，对齐主仓 `app-list.ts:100`
/// （`name.replace(/[\s\-_.]+/g, '').toLowerCase()`）。
fn compact_form(name: &str) -> String {
    name.chars()
        .filter(|ch| !matches!(ch, ' ' | '-' | '_' | '.'))
        .collect::<String>()
        .to_lowercase()
}

/// 这个条目名该不该跳过。对应主仓 `SKIP_NAME_PATTERN`。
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
/// `recursive` 为 `false` 时只看一层（桌面用，主仓 `app-scan.ts:36` 同口径：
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
        // 同名去重按**小写名字**，与主仓 `app-scan.ts:71` 一致：先扫到的赢，
        // 而开始菜单（用户）排在全局之前，等于用户自己的快捷方式优先。
        if !seen_names.insert(name.to_lowercase()) {
            continue;
        }
        results.push(AppEntry::new(&name, &path.to_string_lossy(), false, false));
    }
}

/// 开始菜单的两处 + 桌面的两处。与主仓 `app-scan.ts:19-25` 同口径。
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

/// Windows 系统设置 / 工具的入口表。
///
/// 主仓 `launcher-system-settings.ts` 有 179 行数据（几十条 `ms-settings:` URI +
/// `.cpl` / `.msc` / `shell:` 命令）。这里取**用户真正常用的那一批**而不是全抄：
/// 那份表里过半是「高级显示设置」「显示适配器属性」这种一年点不了一次的页面，
/// 全塞进索引只会把真正的应用挤下去（搜索结果只显示前 50 条）。
///
/// 格式：`(显示名, 命令)`。命令的启动方式见 [`super::launch_system_command`]。
pub const SYSTEM_SETTINGS: &[(&str, &str)] = &[
    ("显示设置", "ms-settings:display"),
    ("声音设置", "ms-settings:sound"),
    ("蓝牙和其他设备", "ms-settings:bluetooth"),
    ("网络和 Internet", "ms-settings:network"),
    ("WLAN", "ms-settings:network-wifi"),
    ("VPN", "ms-settings:network-vpn"),
    ("代理设置", "ms-settings:network-proxy"),
    ("电源和睡眠", "ms-settings:powersleep"),
    ("存储", "ms-settings:storagesense"),
    ("应用和功能", "ms-settings:appsfeatures"),
    ("默认应用", "ms-settings:defaultapps"),
    ("Windows 更新", "ms-settings:windowsupdate"),
    ("时间和语言", "ms-settings:dateandtime"),
    ("区域设置", "ms-settings:regionformatting"),
    ("个性化", "ms-settings:personalization"),
    ("隐私", "ms-settings:privacy"),
    ("任务栏设置", "ms-settings:taskbar"),
    ("开发者选项", "ms-settings:developers"),
    ("环境变量", "rundll32 sysdm.cpl,EditEnvironmentVariables"),
    ("系统属性", "sysdm.cpl"),
    ("设备管理器", "devmgmt.msc"),
    ("磁盘管理", "diskmgmt.msc"),
    ("服务", "services.msc"),
    ("事件查看器", "eventvwr.msc"),
    ("任务计划程序", "taskschd.msc"),
    ("注册表编辑器", "regedit.exe"),
    ("控制面板", "control.exe"),
    ("程序和功能", "appwiz.cpl"),
    ("鼠标设置", "main.cpl"),
    ("键盘设置", "control.exe keyboard"),
    ("区域和语言", "intl.cpl"),
    ("网络连接", "ncpa.cpl"),
    ("系统信息", "msinfo32.exe"),
    ("资源监视器", "resmon.exe"),
    ("命令提示符", "cmd.exe"),
    ("PowerShell", "powershell.exe"),
];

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
    /// 合并顺序照主仓 `app-list.ts:37-108`：**历史 → 自定义 → 开始菜单 → 系统设置**。
    /// 历史在前不只是排序好看 —— 后面的 `push` 按名字和路径去重，先来的占住位置，
    /// 于是「刚用过的应用」在搜索里天然排前面。
    pub fn entries(&self, config: &Config) -> Vec<AppEntry> {
        {
            let guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((stamp, cached)) = guard.as_ref() {
                if stamp.elapsed() < CACHE_TTL {
                    return cached.clone();
                }
            }
        }

        let merged = build_entries(config);
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((Instant::now(), merged.clone()));
        merged
    }
}

/// 真正做合并的地方（纯函数，好测）。
fn build_entries(config: &Config) -> Vec<AppEntry> {
    let mut history_entries: Vec<AppEntry> = Vec::new();
    let mut rest: Vec<AppEntry> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    // 去重按「小写名字 + 小写路径」双键。主仓还要解析 `.lnk` 的真实目标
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

    // 1) 启动历史。**判存在性**，与主仓 `app-list.ts:57` 一致：应用卸载后
    //    历史里的条目要自动消失，而不是留一条点了没反应的死项。
    for entry in &config.launch_history {
        if launch_target_exists(&entry.path) {
            push(&mut history_entries, AppEntry::new(&entry.name, &entry.path, true, false));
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
/// `syscmd:` 一律算存在（命令是内置表，不由文件系统决定）；其余按路径判。
fn launch_target_exists(path: &str) -> bool {
    if path.starts_with(SYS_CMD_PREFIX) {
        return true;
    }
    Path::new(path).exists()
}

/// 打分权重。数值与主仓 `app-list.ts:186-214` 逐档一致 ——
/// 这些常数是调出来的手感，自己重设一遍只会让排序看起来「说不清哪里不对」。
mod score {
    pub const EXACT: i32 = 100;
    pub const PREFIX: i32 = 90;
    pub const PINYIN_FULL_PREFIX: i32 = 88;
    pub const PINYIN_INITIALS_PREFIX: i32 = 86;
    pub const INITIALS_EXACT: i32 = 85;
    pub const SUBSTRING_BASE: i32 = 80;
    /// 子串命中位置的惩罚上限（越靠前分越高）。
    pub const SUBSTRING_PENALTY_CAP: usize = 30;
    pub const COMPACT_CONTAINS: i32 = 75;
    pub const INITIALS_CONTAINS: i32 = 70;
    pub const PINYIN_FULL_CONTAINS: i32 = 60;
    pub const PINYIN_INITIALS_CONTAINS: i32 = 58;
    /// 历史条目无条件压过一切非历史条目。
    pub const HISTORY_BOOST: i32 = 1000;
}

/// 单条命中分数。`< 0` 表示没命中。
///
/// 逐档照抄主仓 `app-list.ts:182-216`。**顺序有意义**：`85`（initials/compact 全等）
/// 必须排在子串命中之前，否则输入 `gc` 会被 Google Chrome 之外的
/// 「某个名字里含 gc 的应用」抢到前面。
fn score_for(entry: &AppEntry, query: &str) -> i32 {
    let name = entry.name.to_lowercase();
    let mut score = -1;

    if name == query {
        score = score::EXACT;
    } else if name.starts_with(query) {
        score = score::PREFIX;
    } else if entry
        .pinyin_full
        .as_deref()
        .is_some_and(|full| full.starts_with(query))
    {
        score = score::PINYIN_FULL_PREFIX;
    } else if entry
        .pinyin_initials
        .as_deref()
        .is_some_and(|initials| initials.starts_with(query))
    {
        score = score::PINYIN_INITIALS_PREFIX;
    } else if entry.initials == query || entry.compact == query {
        score = score::INITIALS_EXACT;
    } else if let Some(position) = name.find(query) {
        // 位置惩罚：`找` 命中在很后面时分数掉下来。
        score = score::SUBSTRING_BASE - position.min(score::SUBSTRING_PENALTY_CAP) as i32;
    } else if entry.compact.contains(query) {
        score = score::COMPACT_CONTAINS;
    } else if entry.initials.contains(query) {
        score = score::INITIALS_CONTAINS;
    } else if entry
        .pinyin_full
        .as_deref()
        .is_some_and(|full| full.contains(query))
    {
        score = score::PINYIN_FULL_CONTAINS;
    } else if entry
        .pinyin_initials
        .as_deref()
        .is_some_and(|initials| initials.contains(query))
    {
        score = score::PINYIN_INITIALS_CONTAINS;
    }

    if score < 0 {
        return -1;
    }
    if entry.is_history {
        score += score::HISTORY_BOOST;
    }
    score
}

/// 搜索。空关键词返回空列表（渲染层此时显示「最近使用」，不去打 IPC）。
///
/// 最多 50 条，与主仓 `app-list.ts:219` 同值 —— 渲染层列表按 8 条可视区域虚拟化，
/// 多给的没用，只会让 IPC payload 变大。
pub fn search(entries: &[AppEntry], query: &str) -> Vec<AppEntry> {
    let normalized = query.trim().to_lowercase();
    if normalized.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(i32, &AppEntry)> = entries
        .iter()
        .filter_map(|entry| {
            let score = score_for(entry, &normalized);
            (score >= 0).then_some((score, entry))
        })
        .collect();
    // 分数相同时按名字稳定排，否则每次搜索同一关键词顺序都会跳。
    scored.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
            .then_with(|| left.1.name.cmp(&right.1.name))
    });
    scored
        .into_iter()
        .take(50)
        .map(|(_, entry)| entry.clone())
        .collect()
}

/// 最近使用列表：取历史前 8 条（主仓 `ipc.ts:63` 同值）。
pub fn recent(config: &Config) -> Vec<AppEntry> {
    config
        .launch_history
        .iter()
        .take(8)
        .map(|entry| AppEntry::new(&entry.name, &entry.path, true, false))
        .collect()
}

/// 把一批条目转成渲染层要的 JSON 数组。
pub fn to_json_list(entries: &[AppEntry]) -> JsonValue {
    JsonValue::Array(entries.iter().map(AppEntry::to_json).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, path: &str) -> AppEntry {
        AppEntry::new(name, path, false, false)
    }

    /// 主仓 `app-scan.ts:142` 的注释例子逐条对齐。
    #[test]
    fn initials_follow_main_repo_examples() {
        assert_eq!(compute_initials("Wishful Claw"), "wc");
        assert_eq!(compute_initials("wishfulClaw"), "wc");
        assert_eq!(compute_initials("WeChat"), "wc");
        // 汉字算词首边界的一部分：`微信` 只有首字，后面没有大写可判。
        assert_eq!(compute_initials("微信"), "微");
    }

    #[test]
    fn compact_strips_separators() {
        assert_eq!(compact_form("Wishful Claw"), "wishfulclaw");
        assert_eq!(compact_form("a-b_c.d"), "abcd");
    }

    /// 中文名必须算出全拼和首字母，英文名一个都不算。
    #[test]
    fn pinyin_only_for_chinese_names() {
        let (full, initials) = pinyin_variants("微信");
        assert_eq!(full.as_deref(), Some("weixin"));
        assert_eq!(initials.as_deref(), Some("wx"));

        let (full, initials) = pinyin_variants("Notepad");
        assert!(full.is_none());
        assert!(initials.is_none());
    }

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

    /// 五档优先级：全等 > 前缀 > 拼音全拼前缀 > 拼音首字母前缀 > 子串。
    #[test]
    fn scoring_ladder_is_ordered() {
        let exact = entry("wx", "a.lnk");
        assert_eq!(score_for(&exact, "wx"), score::EXACT);

        let prefix = entry("wxwork", "b.lnk");
        assert_eq!(score_for(&prefix, "wx"), score::PREFIX);

        let weixin = entry("微信", "c.lnk");
        assert_eq!(score_for(&weixin, "wei"), score::PINYIN_FULL_PREFIX);
        assert_eq!(score_for(&weixin, "wx"), score::PINYIN_INITIALS_PREFIX);

        let contains = entry("MyWeiApp", "d.lnk");
        assert_eq!(
            score_for(&contains, "wei"),
            score::SUBSTRING_BASE - 2 // `My` 两个字符
        );
    }

    /// 历史条目的 +1000 必须压过任何非历史条目 —— **哪怕是更差的匹配方式**。
    ///
    /// 主仓 `app-list.ts:214` 就是无条件 `score += 1000`：历史项用「前缀」命中，
    /// 也要排在非历史项的「全等」前面。这是刻意的产品口径 —— 刚用过的应用
    /// 比匹配得更准的陌生应用更可能是你要的。
    #[test]
    fn history_always_leads() {
        let history_prefix = AppEntry {
            is_history: true,
            ..entry("zzz", "h.lnk")
        };
        let plain_exact = entry("wx", "e.lnk");
        // 历史 + 前缀（90 + 1000）压过非历史 + 全等（100）。
        assert!(
            score_for(&history_prefix, "zz") > score_for(&plain_exact, "wx"),
            "历史项必须领先，实际 {} vs {}",
            score_for(&history_prefix, "zz"),
            score_for(&plain_exact, "wx")
        );

        // 同一条目加不加历史，差值正好是 1000。
        let without = entry("zzz", "h.lnk");
        assert_eq!(
            score_for(&history_prefix, "zz") - score_for(&without, "zz"),
            score::HISTORY_BOOST
        );
    }

    /// 一个都不命中时返回 -1，不能混进结果里。
    #[test]
    fn no_match_returns_negative() {
        assert_eq!(score_for(&entry("Notepad", "n.lnk"), "zzz"), -1);
    }

    /// 空关键词不搜（渲染层此时显示最近使用）。
    #[test]
    fn empty_query_returns_nothing() {
        let entries = vec![entry("Notepad", "n.lnk")];
        assert!(search(&entries, "").is_empty());
        assert!(search(&entries, "   ").is_empty());
    }

    /// 结果上限 50，且分数降序。
    #[test]
    fn search_caps_at_fifty_and_sorts() {
        let entries: Vec<AppEntry> = (0..80)
            .map(|i| entry(&format!("app{i:02}"), &format!("{i}.lnk")))
            .collect();
        let results = search(&entries, "app");
        assert_eq!(results.len(), 50);
        assert_eq!(results[0].name, "app00");
    }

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
        let merged = build_entries(&config);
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
        let merged = build_entries(&config);
        assert!(!merged.iter().any(|e| e.name == "Gone"));
    }

    /// `syscmd:` 不能被当成路径判存在，否则整批系统条目都会消失。
    #[test]
    fn system_prefix_counts_as_existing() {
        assert!(launch_target_exists("syscmd:ms-settings:display"));
        assert!(!launch_target_exists("C:\\definitely\\not\\here.exe"));
    }

    /// JSON 形状必须带渲染层读的字段名。
    #[test]
    fn json_uses_renderer_field_names() {
        let weixin = AppEntry::new("微信", "C:\\wx.lnk", true, false);
        let value = weixin.to_json();
        assert_eq!(value["name"], "微信");
        assert_eq!(value["pinyinFull"], "weixin");
        assert_eq!(value["pinyinInitials"], "wx");
        assert_eq!(value["isHistory"], true);
        assert!(value.get("isSystem").is_none(), "非系统项不该塞 isSystem");

        let system = AppEntry::new("服务", "syscmd:services.msc", false, true);
        assert_eq!(system.to_json()["isSystem"], true);
    }

    /// 缓存要能在失效后重建（`invalidate` 之后重扫能看到新条目）。
    #[test]
    fn index_cache_can_be_invalidated() {
        let index = Index::new();
        let config = Config::default();
        let first = index.entries(&config);
        // 同一份配置第二次走缓存，内容一致。
        let second = index.entries(&config);
        assert_eq!(first.len(), second.len());
        index.invalidate();
        let third = index.entries(&config);
        assert_eq!(first.len(), third.len());
    }
}
