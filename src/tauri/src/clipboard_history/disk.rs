//! 落盘与序列化：`clipboard-history.json` / `clipboard-config.json` 的读写。
//!
//! 容错口径全部照旧实现：文件缺失 / 不是 JSON → 回默认；单条坏了 → **只跳过那一条**，
//! 不让整份历史作废。写盘失败只记日志不上抛。

use std::path::Path;

use serde_json::{json, Value as JsonValue};

use super::model::{
    Config, Entry, CONFIG_FILE_NAME, HISTORY_FILE_NAME, IMAGES_DIR_NAME, DEFAULT_ACCELERATOR,
    LEGACY_DEFAULT_ACCELERATOR,
};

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
/// 三条容错，全部照旧实现 `readHistory()` 的行为：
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
        // 旧实现 `isEntryUsable`（`clipboard-enhancer.ts:153`）同款。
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

/// 写历史。失败只记日志不上抛 —— 旧实现 `writeHistory` 也是纯 try/catch。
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

/// 历史默认唤起键位迁移（T-409）。返回是否真的改了。
///
/// 只认「恰好一条、且正好是旧实现那个历史默认 `Ctrl+Shift+V`」—— 用户自己设过的键
/// （例如 dev 目录里现在是 `Ctrl+Shift+F9`）一个字符都不碰。
///
/// 纯函数、不写盘；落盘与留痕由 [`super::store::Store::load`] 做（与 launcher 同形）。
pub fn migrate_default_accelerator(config: &mut Config) -> bool {
    if config.accelerators.len() != 1 || config.accelerators[0] != LEGACY_DEFAULT_ACCELERATOR {
        return false;
    }
    config.accelerators = vec![DEFAULT_ACCELERATOR.to_string()];
    true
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
