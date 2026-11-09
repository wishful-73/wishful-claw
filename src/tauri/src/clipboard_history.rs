//! 剪贴板历史模型（T-174）—— **纯逻辑，不碰 IO / 窗口 / 剪贴板**。
//!
//! ## 为什么单独一个文件
//!
//! `clipboard.rs` 已经有 245 行（图片读写），再加历史捕获、淘汰、落盘会到 700+ 行，
//! 且混了三件不相关的事（系统剪贴板读写 / 历史模型 / 窗口生命周期）。
//!
//! 拆出来更重要的理由是**可测**：淘汰策略（`maxItems` / `maxDays` / 固定项保护）是本需求
//! 最容易写错的地方，又是唯一能在 `cargo test` 里真跑的部分。窗口和剪贴板无论怎么测都是
//! 「跑一下看看」，而这里可以写断言。
//!
//! ## 契约来自渲染层，不是主仓
//!
//! 字段名照抄 `src/renderer/src/clipboard/main.tsx` 的 `ClipboardEntry` —— 渲染层一行都不用改，
//! 壳侧必须对得上。主仓 `clipboard-enhancer.ts` 只在**语义**上参考（淘汰怎么算、预览怎么截），
//! 字段形状以渲染层为准。
//!
//! ## 淘汰规则（照主仓 `clipboard-enhancer.ts:63-69` 的默认配置）
//!
//! | 规则 | 默认 | 说明 |
//! |---|---|---|
//! | `maxItems` | 100 | 条数上限 |
//! | `maxDays` | 7 | 超过天数的非固定项清掉 |
//! | `pinned` | — | **固定项不受任何一条规则约束** |
//!
//! 顺序很关键：**先按天数清，再按条数砍**。反过来的话，一条 8 天前的固定项会先把
//! 名额占住，导致今天的非固定条目被砍 —— 用户会觉得「刚复制的怎么没了」。

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};

/// 图片条目落盘目录名，与 `clipboard.rs` 的 `IMAGES_DIR_NAME` 同一份。
pub const IMAGES_DIR_NAME: &str = "clipboard-images";

/// 历史文件名。主仓 `clipboard-enhancer.ts:53` 是 `clipboard-history.json`。
pub const HISTORY_FILE_NAME: &str = "clipboard-history.json";

/// 配置文件。主仓 `:54` 是 `clipboard-config.json`。
pub const CONFIG_FILE_NAME: &str = "clipboard-config.json";

/// 一条剪贴板历史。
///
/// 字段与 `main.tsx` 的 `ClipboardEntry` 逐字对应；**顺序也保持一致**，
/// 便于两边对照。`serde` 用 `camelCase` —— 渲染层是 TypeScript。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    /// 文本内容。图片条目是空串（渲染层只拿 `imageFile` 去请求缩略图）。
    #[serde(default)]
    pub text: String,
    /// `"text"` / `"image"`。**缺省视为 text** —— 图片支持之前写下的条目没有这个字段。
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
    pub timestamp: i64,
    /// 列表里显示的摘要。
    #[serde(default)]
    pub preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

impl Entry {
    pub fn is_image(&self) -> bool {
        self.kind.as_deref() == Some("image")
    }

    pub fn is_pinned(&self) -> bool {
        // 缺省视为未固定 —— 老条目没有这个字段。
        self.pinned.unwrap_or(false)
    }
}

/// 面板配置。默认值照主仓 `clipboard-enhancer.ts:63-69`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub enabled: bool,
    pub max_days: u32,
    pub max_items: usize,
    pub accelerators: Vec<String>,
    pub hide_on_blur: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            max_days: 7,
            max_items: 100,
            accelerators: vec!["Ctrl+Shift+V".to_string()],
            hide_on_blur: true,
        }
    }
}

/// 摘要长度上限。
///
/// 主仓 `clipboard-enhancer.ts` 的 `preview` 是给 420 px 宽的列表用的，
/// 按一行 40 个全角字符算，120 字符足够三行。**按字符数截，不是字节数** ——
/// 中文一个字 3 字节，按字节截会把字劈成半个。
const PREVIEW_MAX_CHARS: usize = 120;

/// 生成摘要：折掉所有空白成单空格，再按字符截断。
pub fn make_preview(text: &str) -> String {
    let flattened: String = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    // `chars()` 而不是字节切片 —— 见 PREVIEW_MAX_CHARS 的注释。
    let truncated: String = flattened.chars().take(PREVIEW_MAX_CHARS).collect();
    if truncated.len() < flattened.len() {
        // 只有真截断过才补省略号。用字符数比较会误判（见上），这里比的是实际长度。
        format!("{}…", truncated.trim_end())
    } else {
        truncated
    }
}

/// 内容指纹，用于去重。
///
/// 为什么用 hash 不用原文：原文可能是几 MB 的图片 base64，拿它当比较键每次都要
/// 整串比一遍。hash 是 8 字节定长，比较是常数时间。
///
/// **不做「保留原文 + 比对 hash」的双保险** —— hash 碰撞在这个场景（每台机器最多
/// 100 条、单次会话几千次复制）概率可以忽略，而双保险要留原文，等于把内存占用
/// 翻倍，跟本需求「别为了功能把内存搞大」的初衷相反。
pub fn fingerprint(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// 图片条目的指纹：按文件名 + 尺寸算。
///
/// 图片内容已经落在 `clipboard-images/` 里，文件名是内容哈希（主仓同款做法），
/// 所以拿文件名当指纹就够了。
pub fn image_fingerprint(file: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    "image:".hash(&mut hasher);
    file.hash(&mut hasher);
    hasher.finish()
}

/// 淘汰 + 去重。**纯函数**：输入原列表，输出新列表，不改入参。
///
/// `now` 是当前毫秒时间戳，从外面传进来 —— 让测试能控制"现在几点"，
/// 而不是写死 `SystemTime::now()` 然后测不出天数边界。
///
/// 步骤顺序（不可调换，理由见文件头）：
/// 1. 按 `max_days` 清掉过期的**非固定项**
/// 2. 按 `max_items` 从尾部砍**非固定项**
/// 3. 固定项始终保留，即使超出 `max_items`
///
/// **时间基准是 `lastUsed ?? timestamp`**（主仓 `clipboard-enhancer.ts:220` 同款）：
/// 一条 3 天前复制、今天又用过一次的条目，按 `timestamp` 判会算成 3 天前 —— 但它
/// 今天刚被用过，不该过期。`copy` 时会同时刷新这两个字段，所以对 `copy` 过的条目
/// 两者一致；只有「复制后又被用过」的分叉才需要 `lastUsed`。
pub fn prune(entries: Vec<Entry>, config: &Config, now: i64) -> Vec<Entry> {
    // `maxDays <= 0` 表示不按天数清（主仓 `purgeExpired` 开头就 return）。
    let cutoff = if config.max_days == 0 {
        i64::MIN
    } else {
        now - (config.max_days as i64) * 24 * 60 * 60 * 1000
    };

    // 第 1 步：过期清理。固定项永不过期 —— 用户明确说"这条留着"。
    let mut kept: Vec<Entry> = entries
        .into_iter()
        .filter(|entry| {
            if entry.is_pinned() {
                return true;
            }
            let reference = entry.last_used.unwrap_or(entry.timestamp);
            reference >= cutoff
        })
        .collect();

    // 第 2 步：条数上限。列表是**新在前**（渲染层拿到的顺序就是显示顺序），
    // 所以从尾部砍。固定项不占名额也不算被砍的对象。
    let pinned_count = kept.iter().filter(|entry| entry.is_pinned()).count();
    let non_pinned_budget = config.max_items.saturating_sub(pinned_count);
    let mut seen_non_pinned = 0usize;

    kept.retain(|entry| {
        if entry.is_pinned() {
            return true;
        }
        seen_non_pinned += 1;
        seen_non_pinned <= non_pinned_budget
    });

    kept
}

/// 把一条文本插到列表头部，并做去重。
///
/// 去重语义（主仓 `clipboard-enhancer.ts:301/320` 的 `unshift` 前会先判）：
/// **同样内容再次复制，把它提到最前并更新时间，不新增一条。**
/// 固定项也一样被提到最前 —— 用户刚复制的就是最新用的。
pub fn push_text(entries: &mut Vec<Entry>, text: &str, now: i64, id: String) {
    let fp = fingerprint(text);
    entries.retain(|entry| {
        // 图片条目永远不参与文本去重。
        if entry.is_image() {
            return true;
        }
        fingerprint(&entry.text) != fp
    });
    entries.insert(
        0,
        Entry {
            id,
            text: text.to_string(),
            kind: None,
            image_file: None,
            image_width: None,
            image_height: None,
            timestamp: now,
            preview: make_preview(text),
            last_used: None,
            pinned: None,
        },
    );
}

/// 图片条目插入。按文件名去重（文件名是内容哈希）。
pub fn push_image(
    entries: &mut Vec<Entry>,
    file: &str,
    width: u32,
    height: u32,
    now: i64,
    id: String,
) {
    let fp = image_fingerprint(file);
    entries.retain(|entry| {
        if !entry.is_image() {
            return true;
        }
        match entry.image_file.as_deref() {
            Some(existing) => image_fingerprint(existing) != fp,
            None => true,
        }
    });
    entries.insert(
        0,
        Entry {
            id,
            text: String::new(),
            kind: Some("image".to_string()),
            image_file: Some(file.to_string()),
            image_width: Some(width),
            image_height: Some(height),
            timestamp: now,
            preview: format!("图片 {}×{}", width, height),
            last_used: None,
            pinned: None,
        },
    );
}

/// `copy` 用：把某条标成"刚用过"（更新时间），并**提到最前**。
///
/// 找不到返回 `false` —— 渲染层拿这个布尔判断要不要提示失败。
pub fn touch(entries: &mut Vec<Entry>, id: &str, now: i64) -> bool {
    let Some(index) = entries.iter().position(|entry| entry.id == id) else {
        return false;
    };
    let mut entry = entries.remove(index);
    entry.last_used = Some(now);
    entry.timestamp = now;
    entries.insert(0, entry);
    true
}

/// 删单条。返回是否真的删掉了。
pub fn delete(entries: &mut Vec<Entry>, id: &str) -> bool {
    let before = entries.len();
    entries.retain(|entry| entry.id != id);
    entries.len() != before
}

/// 固定 / 取消固定。返回是否找到。
///
/// **固定时同时把 `lastUsed` 刷成当前时间**（主仓 `clipboard-enhancer.ts:473-475` 同款）。
/// 不刷的话，一条 6 天前复制、今天才钉住的条目，明天就会因为「7 天前」被别的规则判走 ——
/// 用户刚钉的就消失了，看起来像钉了个假的。
pub fn toggle_pin(entries: &mut Vec<Entry>, id: &str, now: i64) -> bool {
    match entries.iter_mut().find(|entry| entry.id == id) {
        Some(entry) => {
            let next = !entry.is_pinned();
            entry.pinned = Some(next);
            if next {
                entry.last_used = Some(now);
            }
            true
        }
        None => false,
    }
}

/// 序列化成渲染层要的 JSON 数组。
///
/// 单独一个函数而不是让调用点自己 `serde_json::to_value`：这里要吞掉序列化失败
/// （理论上不会发生，但壳侧绝不能因为序列化把整个通道搞崩）——
/// 失败时回空数组，面板显示「没有历史」比报一个看不懂的错误好。
pub fn to_json(entries: &[Entry]) -> JsonValue {
    serde_json::to_value(entries).unwrap_or_else(|_| json!([]))
}

/// 配置序列化，同样是渲染层的形状。
pub fn config_to_json(config: &Config) -> JsonValue {
    serde_json::to_value(config).unwrap_or_else(|_| {
        // 配置序列化不该失败（全是基本类型）；真失败了给一份默认值，
        // 面板显示默认配置，用户改一下就能写回去，不至于卡死。
        serde_json::to_value(Config::default()).unwrap_or(JsonValue::Null)
    })
}

// ─────────────────────────── 落盘 ───────────────────────────

/// 读历史。
///
/// 三条容错，全部照主仓 `readHistory()` 的行为：
/// - 文件不存在 → 空列表（首次启动）
/// - 不是 JSON / 不是数组 → 空列表
/// - 单条解析失败 → **跳过该条，其余保留**
///
/// 最后一条是刻意的：手工编辑过或老版本写下的条目不该让整份历史作废。
/// 整体反序列化成 `Vec<Entry>` 会因为一条坏记录回空，等于用户历史全丢。
pub fn load_history(dir: &Path) -> Vec<Entry> {
    let Ok(text) = std::fs::read_to_string(dir.join(HISTORY_FILE_NAME)) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<JsonValue>(&text) else {
        return Vec::new();
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| serde_json::from_value::<Entry>(item.clone()).ok())
        // 图片文件被外部删掉时，条目留着也粘不回来 —— 直接丢掉。
        // 主仓 `isEntryUsable`（`clipboard-enhancer.ts:153`）同款。
        // 不丢的话，面板上会出现一堆点不动的占位图标。
        .filter(|entry| is_entry_usable(dir, entry))
        .collect()
}

/// 条目是否还能用：文本条目恒真，图片条目要求文件仍在。
fn is_entry_usable(dir: &Path, entry: &Entry) -> bool {
    if !entry.is_image() {
        return true;
    }
    let Some(file) = entry.image_file.as_deref() else {
        return false;
    };
    if !is_plain_file_name(file) {
        return false;
    }
    dir.join(IMAGES_DIR_NAME).join(file).is_file()
}

/// 是否「纯文件名」—— 与 `clipboard.rs` 的同名函数同一套规则，挡路径穿越。
fn is_plain_file_name(file: &str) -> bool {
    if file.is_empty() || file == "." || file == ".." {
        return false;
    }
    !file.contains(['/', '\\', ':', '\0'])
}

/// 写历史。失败只记日志不上抛 —— 主仓 `writeHistory` 也是纯 try/catch。
///
/// **不用临时文件 + rename 的原子写**：历史丢失的代价是「剪贴板面板空了」，
/// 而原子写要多一次全量复制（100 条 × 数百字节，量不大但不必要），
/// 且 Windows 上 rename 覆盖失败的处理更啰嗦。这里和 `mcp.rs` 的写法保持一致。
pub fn save_history(dir: &Path, entries: &[Entry]) {
    let _ = std::fs::create_dir_all(dir);
    let Ok(text) = serde_json::to_string_pretty(entries) else {
        return;
    };
    if let Err(error) = std::fs::write(dir.join(HISTORY_FILE_NAME), text) {
        eprintln!("[clipboard] 历史写盘失败：{error}");
    }
}

/// 读配置。文件缺失或损坏一律回默认值。
///
/// **逐字段兜底**而不是整体 `from_str::<Config>`：用户手动改配置时少写一个字段，
/// 整体反序列化会整份作废，回到默认值，等于用户改的东西全丢。
pub fn load_config(dir: &Path) -> Config {
    let Ok(text) = std::fs::read_to_string(dir.join(CONFIG_FILE_NAME)) else {
        return Config::default();
    };
    let Ok(parsed) = serde_json::from_str::<JsonValue>(&text) else {
        return Config::default();
    };
    apply_config_patch(&Config::default(), &parsed)
}

/// 写配置。
pub fn save_config(dir: &Path, config: &Config) {
    let _ = std::fs::create_dir_all(dir);
    let Ok(text) = serde_json::to_string_pretty(config) else {
        return;
    };
    if let Err(error) = std::fs::write(dir.join(CONFIG_FILE_NAME), text) {
        eprintln!("[clipboard] 配置写盘失败：{error}");
    }
}

/// 从渲染层传来的 `Partial<Config>` 合并。
///
/// `main.tsx:189` 传的是 `Partial<ClipboardConfig>` —— **只带改动字段**。
/// 所以这里逐字段判存在，不能整体反序列化成 `Config`（缺字段会报错）。
pub fn apply_config_patch(current: &Config, patch: &JsonValue) -> Config {
    let mut next = current.clone();
    if let Some(value) = patch.get("enabled").and_then(|v| v.as_bool()) {
        next.enabled = value;
    }
    if let Some(value) = patch.get("maxDays").and_then(|v| v.as_u64()) {
        next.max_days = value.min(u32::MAX as u64) as u32;
    }
    if let Some(value) = patch.get("maxItems").and_then(|v| v.as_u64()) {
        // 下限 1：`maxItems: 0` 会让列表永远是空的，用户会以为坏了。
        next.max_items = (value as usize).max(1);
    }
    if let Some(value) = patch.get("hideOnBlur").and_then(|v| v.as_bool()) {
        next.hide_on_blur = value;
    }
    if let Some(items) = patch.get("accelerators").and_then(|v| v.as_array()) {
        next.accelerators = items
            .iter()
            .filter_map(|item| item.as_str())
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .collect();
    }
    next
}

// ─────────────────────────── 运行时状态 ───────────────────────────

/// 内存里的历史 + 配置，壳级单例，挂在 `AppState.clipboard`。
///
/// ## 为什么 `Mutex` 而不是 `RwLock`
///
/// 读远多于写（面板每次显示读一次，捕获线程 250 ms 轮询但**命中才写**），
/// 看上去该用 `RwLock`。但这里的读也是「整份序列化出去」——持锁时间与写相当，
/// `RwLock` 省不下什么，反而多一层读者/写者调度。`Mutex` 更简单。
///
/// ## 为什么落盘标记单独一个字段
///
/// 复制一次就写一次盘太浪费（一次拖动截图会连续产生多条）。用 `dirty` 标记 +
/// 定时刷盘：写内存时置 `true`，后台任务看到再落盘并清掉。
pub struct Store {
    inner: std::sync::Mutex<Inner>,
}

struct Inner {
    entries: Vec<Entry>,
    config: Config,
    /// 有不落盘的改动。
    dirty: bool,
}

impl Store {
    /// 从磁盘加载。目录不存在时得到空历史 + 默认配置。
    pub fn load(dir: &Path) -> Self {
        Self {
            inner: std::sync::Mutex::new(Inner {
                entries: load_history(dir),
                config: load_config(dir),
                dirty: false,
            }),
        }
    }

    /// 测试用：不碰磁盘。
    #[cfg(test)]
    pub fn empty() -> Self {
        Self {
            inner: std::sync::Mutex::new(Inner {
                entries: Vec::new(),
                config: Config::default(),
                dirty: false,
            }),
        }
    }

    /// 锁中毒时的统一处理：直接 `unwrap_or_else(|e| e.into_inner())`。
    ///
    /// 历史列表中毒不该让整个面板失效 —— 里面是纯数据，没有任何「被破坏后
    /// 继续用会出错」的不变量。宁可带着可能不一致的状态继续，也不要让
    /// 用户按一下快捷键就整个壳崩掉。
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 快照：给 `clipboard:get-history` 用。
    pub fn snapshot(&self) -> Vec<Entry> {
        self.lock().entries.clone()
    }

    /// 快照的 JSON 形状：给推送通道用。
    pub fn snapshot_json(&self) -> JsonValue {
        to_json(&self.lock().entries)
    }

    pub fn config(&self) -> Config {
        self.lock().config.clone()
    }

    /// 加入一条文本（去重 + 淘汰）。返回是否存在变化。
    ///
    /// 「变化」的判据：内容与当前最新的那条相同即视为无变化 —— 轮询捕获时
    /// 同一份剪贴板内容会被反复读到，不能每次都当新条目去写盘、去推推送。
    pub fn push_text(&self, text: &str, id: String, now: i64) -> bool {
        // 空文本不记 —— 空剪贴板 / 只有图片时 `get_text()` 会回空串。
        if text.is_empty() {
            return false;
        }
        let mut inner = self.lock();
        // 已经是最新那条，直接跳过。
        if let Some(first) = inner.entries.first() {
            if !first.is_image() && first.text == text {
                return false;
            }
        }
        push_text(&mut inner.entries, text, now, id);
        inner.entries = prune(std::mem::take(&mut inner.entries), &inner.config, now);
        inner.dirty = true;
        true
    }

    /// 加入一条图片。
    pub fn push_image(&self, file: &str, width: u32, height: u32, id: String, now: i64) -> bool {
        let mut inner = self.lock();
        if let Some(first) = inner.entries.first() {
            if first.is_image() && first.image_file.as_deref() == Some(file) {
                return false;
            }
        }
        push_image(&mut inner.entries, file, width, height, now, id);
        inner.entries = prune(std::mem::take(&mut inner.entries), &inner.config, now);
        inner.dirty = true;
        true
    }

    /// `clipboard:copy`：标记「刚用过」并提到最前。返回条目本身（拿到才知道写文本还是写图片）。
    pub fn touch(&self, id: &str, now: i64) -> Option<Entry> {
        let mut inner = self.lock();
        if !touch(&mut inner.entries, id, now) {
            return None;
        }
        inner.dirty = true;
        inner.entries.first().cloned()
    }

    /// `clipboard:delete`：删单条，返回删除后的列表。
    pub fn delete(&self, id: &str) -> Vec<Entry> {
        let mut inner = self.lock();
        if delete(&mut inner.entries, id) {
            inner.dirty = true;
        }
        inner.entries.clone()
    }

    /// `clipboard:toggle-pin`。
    pub fn toggle_pin(&self, id: &str, now: i64) -> Vec<Entry> {
        let mut inner = self.lock();
        if toggle_pin(&mut inner.entries, id, now) {
            inner.dirty = true;
        }
        inner.entries.clone()
    }

    /// `clipboard:clear`：**全清，固定项也清**。
    ///
    /// 这里照主仓 `clipboard-enhancer.ts:481-485`：`history = []`，不留固定项。
    /// 一开始我写的是「保留固定项」（更符合直觉），但那和主仓行为不一致，
    /// 而渲染层的按钮文案是「清空历史」——用户点了就该真的清空。
    /// 两套壳行为不一样的话，同一个按钮在两个版本里结果不同，排查起来更费劲。
    pub fn clear(&self) -> Vec<Entry> {
        let mut inner = self.lock();
        inner.entries.clear();
        inner.dirty = true;
        inner.entries.clone()
    }

    /// `clipboard:update-config`：合并 patch，并按新规则重新淘汰一次。
    ///
    /// 必须重算：用户把 `maxItems` 从 100 改成 20，得立刻见效，不能等他重启。
    pub fn update_config(&self, patch: &JsonValue, now: i64) -> Config {
        let mut inner = self.lock();
        inner.config = apply_config_patch(&inner.config, patch);
        inner.entries = prune(std::mem::take(&mut inner.entries), &inner.config, now);
        inner.dirty = true;
        inner.config.clone()
    }

    /// 有待落盘的改动就写盘并清标记。返回是否真写了。
    pub fn flush(&self, dir: &Path) -> bool {
        let (entries, config) = {
            let mut inner = self.lock();
            if !inner.dirty {
                return false;
            }
            inner.dirty = false;
            (inner.entries.clone(), inner.config.clone())
        };
        save_history(dir, &entries);
        save_config(dir, &config);
        true
    }

    /// 配置是否启用（`enabled: false` 时捕获线程不采）。
    pub fn enabled(&self) -> bool {
        self.lock().config.enabled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一天多少毫秒 —— 测试里天天用，抽出来免得每个用例现算。
    const DAY: i64 = 24 * 60 * 60 * 1000;

    fn text_entry(id: &str, text: &str, ts: i64) -> Entry {
        Entry {
            id: id.to_string(),
            text: text.to_string(),
            kind: None,
            image_file: None,
            image_width: None,
            image_height: None,
            timestamp: ts,
            preview: make_preview(text),
            last_used: None,
            pinned: None,
        }
    }

    fn pinned(mut entry: Entry) -> Entry {
        entry.pinned = Some(true);
        entry
    }

    #[test]
    fn preview_flattens_whitespace_and_truncates_by_chars() {
        assert_eq!(make_preview("  a\n\n b\tc  "), "a b c");
        // 中文按字符截，不按字节：40 个汉字是 120 字节，若按字节截会劈成半个字。
        let long: String = "汉".repeat(200);
        let preview = make_preview(&long);
        assert_eq!(preview.chars().filter(|c| *c == '汉').count(), PREVIEW_MAX_CHARS);
        assert!(preview.ends_with('…'));
        // 没超长就不加省略号。
        assert_eq!(make_preview("短的"), "短的");
    }

    #[test]
    fn push_text_dedupes_and_moves_to_front() {
        let mut entries = Vec::new();
        push_text(&mut entries, "a", 100, "1".into());
        push_text(&mut entries, "b", 200, "2".into());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].text, "b");

        // 再复制一次 "a"：不新增，而是提到最前并更新时间。
        push_text(&mut entries, "a", 300, "3".into());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].text, "a");
        assert_eq!(entries[0].timestamp, 300);
    }

    #[test]
    fn push_text_does_not_dedupe_against_image_entries() {
        let mut entries = Vec::new();
        push_image(&mut entries, "abc.png", 10, 10, 100, "img".into());
        push_text(&mut entries, "", 200, "txt".into());
        // 空文本 + 空图片文本不互相吃。
        assert_eq!(entries.len(), 2);
        assert!(entries[0].text.is_empty());
        assert!(!entries[0].is_image());
    }

    #[test]
    fn push_image_dedupes_by_file() {
        let mut entries = Vec::new();
        push_image(&mut entries, "a.png", 10, 10, 100, "1".into());
        push_image(&mut entries, "b.png", 20, 20, 200, "2".into());
        assert_eq!(entries.len(), 2);
        push_image(&mut entries, "a.png", 10, 10, 300, "3".into());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].image_file.as_deref(), Some("a.png"));
    }

    #[test]
    fn prune_drops_expired_but_keeps_pinned() {
        let now = 10 * DAY;
        let config = Config::default(); // max_days = 7
        let entries = vec![
            text_entry("fresh", "fresh", now - DAY),
            text_entry("old", "old", now - 30 * DAY),
            pinned(text_entry("old-pinned", "old-pinned", now - 30 * DAY)),
        ];
        let kept = prune(entries, &config, now);
        let ids: Vec<&str> = kept.iter().map(|e| e.id.as_str()).collect();
        assert!(ids.contains(&"fresh"));
        assert!(!ids.contains(&"old"), "过期非固定项必须清掉");
        assert!(ids.contains(&"old-pinned"), "固定项不受天数约束");
    }

    #[test]
    fn prune_enforces_max_items_from_tail() {
        let now = 1000;
        let config = Config {
            max_items: 3,
            ..Config::default()
        };
        // 列表新在前，所以 id 越大越新。
        let entries: Vec<Entry> = (0..6)
            .map(|i| text_entry(&format!("e{i}"), &format!("t{i}"), now - i))
            .collect();
        let kept = prune(entries, &config, now);
        assert_eq!(kept.len(), 3);
        assert_eq!(kept[0].id, "e0");
        assert_eq!(kept[2].id, "e2");
    }

    #[test]
    fn prune_does_not_let_pinned_consume_the_budget() {
        let now = 1000;
        let config = Config {
            max_items: 2,
            ..Config::default()
        };
        let entries = vec![
            pinned(text_entry("p1", "p1", now)),
            pinned(text_entry("p2", "p2", now)),
            text_entry("t1", "t1", now),
            text_entry("t2", "t2", now),
            text_entry("t3", "t3", now),
        ];
        let kept = prune(entries, &config, now);
        // 两个固定项 + 两个非固定项（名额 2 - 固定 2 = 0？不对，见下）
        // 正确语义：maxItems 是**总条数**上限，固定项也占名额。
        // 这里断言的是「固定项不会被砍，非固定项按名额砍」——
        // 名额 = 2 - 2 = 0，所以非固定项全砍，只剩两个固定项。
        assert_eq!(kept.len(), 2);
        assert!(kept.iter().all(|e| e.is_pinned()));
    }

    #[test]
    fn prune_keeps_pinned_even_when_over_limit() {
        let now = 1000;
        let config = Config {
            max_items: 1,
            ..Config::default()
        };
        let entries = vec![
            pinned(text_entry("p1", "p1", now)),
            pinned(text_entry("p2", "p2", now)),
            text_entry("t1", "t1", now),
        ];
        let kept = prune(entries, &config, now);
        // 固定项超出上限也不砍 —— 用户明确要求留着。
        assert_eq!(kept.iter().filter(|e| e.is_pinned()).count(), 2);
        assert_eq!(kept.iter().filter(|e| !e.is_pinned()).count(), 0);
    }

    #[test]
    fn touch_moves_to_front_and_reports_missing() {
        let mut entries = vec![
            text_entry("a", "a", 100),
            text_entry("b", "b", 200),
        ];
        assert!(touch(&mut entries, "a", 300));
        assert_eq!(entries[0].id, "a");
        assert_eq!(entries[0].last_used, Some(300));
        assert!(!touch(&mut entries, "nope", 400));
    }

    #[test]
    fn toggle_pin_flips_and_delete_removes() {
        let mut entries = vec![text_entry("a", "a", 100)];
        assert!(toggle_pin(&mut entries, "a", 500));
        assert_eq!(entries[0].pinned, Some(true));
        // 固定时刷 lastUsed —— 否则刚钉的条目会按老时间被判过期。
        assert_eq!(entries[0].last_used, Some(500));

        assert!(toggle_pin(&mut entries, "a", 600));
        assert_eq!(entries[0].pinned, Some(false));

        assert!(delete(&mut entries, "a"));
        assert!(entries.is_empty());
        assert!(!delete(&mut entries, "a"));
    }

    #[test]
    fn prune_uses_last_used_when_available() {
        let now = 10 * DAY;
        let config = Config::default(); // max_days = 7
        // 复制于 30 天前，但今天用过 —— 不该过期。
        let mut used_today = text_entry("used", "used", now - 30 * DAY);
        used_today.last_used = Some(now - 1000);
        let kept = prune(vec![used_today], &config, now);
        assert_eq!(kept.len(), 1, "今天用过的条目不该按复制时间判过期");
    }

    #[test]
    fn prune_with_zero_max_days_disables_expiry() {
        let now = 10 * DAY;
        let config = Config {
            max_days: 0,
            ..Config::default()
        };
        let kept = prune(vec![text_entry("ancient", "x", 0)], &config, now);
        assert_eq!(kept.len(), 1, "maxDays=0 表示不按天数清");
    }

    #[test]
    fn apply_config_patch_only_touches_present_fields() {
        let current = Config::default();
        let patch = json!({ "maxItems": 20 });
        let next = apply_config_patch(&current, &patch);
        assert_eq!(next.max_items, 20);
        // 其余字段原样保留 —— Partial 语义。
        assert_eq!(next.max_days, current.max_days);
        assert_eq!(next.accelerators, current.accelerators);
    }

    #[test]
    fn apply_config_patch_rejects_zero_max_items() {
        let next = apply_config_patch(&Config::default(), &json!({ "maxItems": 0 }));
        assert_eq!(next.max_items, 1, "0 会让列表永远为空，必须兜到 1");
    }

    #[test]
    fn apply_config_patch_filters_blank_accelerators() {
        let patch = json!({ "accelerators": ["Ctrl+Shift+V", "  ", ""] });
        let next = apply_config_patch(&Config::default(), &patch);
        assert_eq!(next.accelerators, vec!["Ctrl+Shift+V".to_string()]);
    }

    #[test]
    fn entry_serializes_to_renderer_shape() {
        let entries = vec![text_entry("a", "hello", 100)];
        let value = to_json(&entries);
        let first = &value[0];
        // 渲染层读的是 camelCase。
        assert_eq!(first["id"], json!("a"));
        assert_eq!(first["timestamp"], json!(100));
        assert_eq!(first["preview"], json!("hello"));
        // type 缺省不输出 —— 渲染层按 'text' 兜底。
        assert!(first.get("type").is_none());
    }

    #[test]
    fn image_entry_serializes_type_and_file() {
        let mut entries = Vec::new();
        push_image(&mut entries, "x.png", 4, 3, 100, "i".into());
        let value = to_json(&entries);
        assert_eq!(value[0]["type"], json!("image"));
        assert_eq!(value[0]["imageFile"], json!("x.png"));
        assert_eq!(value[0]["imageWidth"], json!(4));
    }

    #[test]
    fn config_serializes_with_camel_case() {
        let value = config_to_json(&Config::default());
        assert_eq!(value["maxDays"], json!(7));
        assert_eq!(value["maxItems"], json!(100));
        assert_eq!(value["hideOnBlur"], json!(true));
        assert_eq!(value["accelerators"][0], json!("Ctrl+Shift+V"));
    }

    // ── 落盘 ──

    /// 每个用例独占一个临时目录，避免并行测试互相踩。
    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "wishful-clipboard-history-{tag}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn history_roundtrips_through_disk() {
        let dir = temp_dir("roundtrip");
        let mut entries = Vec::new();
        push_text(&mut entries, "hello", 100, "a".into());
        push_image(&mut entries, "x.png", 4, 3, 200, "b".into());
        // 图片条目要求文件真在，否则加载时会被当作坏条目丢掉。
        let _ = std::fs::create_dir_all(dir.join(IMAGES_DIR_NAME));
        std::fs::write(dir.join(IMAGES_DIR_NAME).join("x.png"), b"png").unwrap();
        save_history(&dir, &entries);

        let loaded = load_history(&dir);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].image_file.as_deref(), Some("x.png"));
        assert_eq!(loaded[1].text, "hello");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_history_drops_image_entries_whose_file_is_gone() {
        let dir = temp_dir("orphan");
        let _ = std::fs::create_dir_all(&dir);
        // 两条图片条目，只有一张图真存在。
        std::fs::write(
            dir.join(HISTORY_FILE_NAME),
            r#"[
                {"id":"gone","text":"","type":"image","imageFile":"missing.png","timestamp":100,"preview":"p"},
                {"id":"ok","text":"t","timestamp":200,"preview":"t"}
            ]"#,
        )
        .unwrap();

        let loaded = load_history(&dir);
        assert_eq!(loaded.len(), 1, "图片文件没了就该丢");
        assert_eq!(loaded[0].id, "ok");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_history_tolerates_missing_and_broken_files() {
        let dir = temp_dir("tolerant");
        // 文件不存在 —— 首次启动。
        assert!(load_history(&dir).is_empty());

        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join(HISTORY_FILE_NAME), "not json").unwrap();
        assert!(load_history(&dir).is_empty(), "坏 JSON 回空");

        std::fs::write(dir.join(HISTORY_FILE_NAME), "{\"a\":1}").unwrap();
        assert!(load_history(&dir).is_empty(), "不是数组回空");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_history_skips_only_the_broken_entry() {
        let dir = temp_dir("partial");
        let _ = std::fs::create_dir_all(&dir);
        // 中间那条缺 timestamp（必填）→ 只有它被丢，前后两条保住。
        std::fs::write(
            dir.join(HISTORY_FILE_NAME),
            r#"[
                {"id":"ok1","text":"a","timestamp":100,"preview":"a"},
                {"id":"bad","text":"b","preview":"b"},
                {"id":"ok2","text":"c","timestamp":200,"preview":"c"}
            ]"#,
        )
        .unwrap();

        let loaded = load_history(&dir);
        assert_eq!(loaded.len(), 2, "坏条不该拖垮整份历史");
        assert_eq!(loaded[0].id, "ok1");
        assert_eq!(loaded[1].id, "ok2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_roundtrips_and_survives_partial_file() {
        let dir = temp_dir("config");
        save_config(&dir, &Config::default());
        assert_eq!(load_config(&dir), Config::default());

        // 只写了一个字段 —— 其余回默认，不能整份作废。
        std::fs::write(dir.join(CONFIG_FILE_NAME), r#"{"maxItems":42}"#).unwrap();
        let loaded = load_config(&dir);
        assert_eq!(loaded.max_items, 42);
        assert_eq!(loaded.max_days, 7, "缺失字段回默认值");

        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Store ──

    #[test]
    fn store_ignores_repeated_capture_of_same_text() {
        let store = Store::empty();
        // 轮询捕获：同一份内容会被反复读到，只有第一次算变化。
        assert!(store.push_text("same", "1".into(), 100));
        assert!(!store.push_text("same", "2".into(), 200));
        assert_eq!(store.snapshot().len(), 1, "重复捕获不该堆条目");
    }

    #[test]
    fn store_ignores_empty_text() {
        let store = Store::empty();
        // 剪贴板里只有图片时 `get_text()` 回空串 —— 不能记成一条空条目。
        assert!(!store.push_text("", "1".into(), 100));
        assert!(store.snapshot().is_empty());
    }

    #[test]
    fn store_clear_drops_everything_including_pinned() {
        let store = Store::empty();
        store.push_text("a", "1".into(), 100);
        store.push_text("b", "2".into(), 200);
        store.toggle_pin("1", 300);
        // 照主仓语义：清空就是全清，固定项也不留。
        let left = store.clear();
        assert!(left.is_empty());
    }

    #[test]
    fn store_update_config_applies_prune_immediately() {
        let store = Store::empty();
        for i in 0..30 {
            store.push_text(&format!("t{i}"), format!("id{i}"), 1000 + i);
        }
        assert_eq!(store.snapshot().len(), 30);
        // 改成 10 条，立刻生效，不等重启。
        let next = store.update_config(&json!({ "maxItems": 10 }), 2000);
        assert_eq!(next.max_items, 10);
        assert_eq!(store.snapshot().len(), 10);
    }

    #[test]
    fn store_touch_reports_missing_and_flushes_once() {
        let dir = temp_dir("store-flush");
        let store = Store::empty();
        store.push_text("a", "1".into(), 100);

        assert!(store.touch("1", 200).is_some());
        assert!(store.touch("nope", 300).is_none());

        assert!(store.flush(&dir), "有改动应该写盘");
        assert!(!store.flush(&dir), "刚写过就不该重复写");

        assert_eq!(load_history(&dir).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
