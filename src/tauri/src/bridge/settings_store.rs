//! `settings/general.json` 的读写（T-239 从 `bridge.rs` 拆出）。
//!
//! 为什么单独成模块：这一整段是**纯文件 I/O** —— 入参只有 `data_dir: &Path` 和
//! 一个 MessagePack 参数表，不碰 `AppState`、不碰 worker。原先它夹在 `local_channel`
//! 和 provider 存储之间，改它要在 1600 行里翻。
//!
//! 保留的行为约定（都是踩出来的）：
//! - **BOM 必须剥**：PowerShell `Set-Content -Encoding UTF8` 会加 BOM，`serde_json`
//!   解析带 BOM 的文件直接失败 —— 2026-11-05 实测因此清空过一次整份设置，见 `tests.rs`。
//! - **解析失败时拒绝覆盖**：`SettingsRead` 三态区分「没有 / 好的 / 坏的」，写路径只在
//!   「好的」或「没有」时才写，坏了就报错 —— 宁可写不进去，也不能把剩下的键清掉。

use std::path::{Path, PathBuf};

use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use super::value::{map_get, map_str, mp_to_json};

// ───────────────────────── settings / config 落盘 ─────────────────────────

const SETTINGS_DIRECTORY_NAME: &str = "settings";
const SETTINGS_FILE_NAME: &str = "general.json";

pub(crate) fn settings_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SETTINGS_DIRECTORY_NAME).join(SETTINGS_FILE_NAME)
}

/// 剥掉 UTF-8 BOM。
///
/// **这是 T-083 的根因，不是洁癖。** `serde_json` 不认 BOM，字节流以
/// `EF BB BF` 开头时 `from_str` 直接报 `expected value at line 1 column 1`。
/// 而 Windows 上一堆工具会“顺手”加上 BOM —— PowerShell 5.1 的
/// `Set-Content -Encoding UTF8`、记事本另存为 UTF-8、部分编辑器默认配置。
///
/// 2026-11-05 实测踩穿：我用 PowerShell 改了 `settings/general.json` 里一个字段，
/// 文件被加上 BOM → 壳解析失败 → 当成空表 → 下一次 `config:set` 把整份设置
/// （`wishfulclaw-settings` / `wishfulclaw-agent` / 水位线全在内）写成只剩 2 个键。
pub(crate) fn strip_bom(raw: &str) -> &str {
    raw.strip_prefix('\u{feff}').unwrap_or(raw)
}

/// `read_settings_map` 的结果。
///
/// 三种状态必须分开，**不能都塌成「空表」**（T-083 的教训）：
///
/// | 变体 | 含义 | 写回时该怎么做 |
/// |---|---|---|
/// | `Missing` | 文件不存在（首次启动） | 正常写新文件 |
/// | `Ok(map)` | 解析成功 | 正常合并写回 |
/// | `Corrupt` | 文件存在但解析失败 | **拒绝写回** —— 否则等于拿空表覆盖用户全部设置 |
pub enum SettingsRead {
    Missing,
    Ok(JsonMap<String, JsonValue>),
    Corrupt(String),
}

impl SettingsRead {
    /// 拿到表就返回，拿不到（缺失 / 损坏）都给空表。
    ///
    /// 只给**只读**调用方用（`settings:get` / 调度器读配置）。
    /// 写路径必须用 `into_map_for_write` —— 它会把 `Corrupt` 变成错误。
    pub fn map_or_empty(self) -> JsonMap<String, JsonValue> {
        match self {
            SettingsRead::Ok(map) => map,
            _ => JsonMap::new(),
        }
    }

    /// 写路径专用：损坏时返回错误，**绝不返回空表**。
    ///
    /// 拿空表去 `write_settings` 就是整份设置清零 —— 这正是 T-083 丢掉
    /// 5 个键里 3 个的机制。
    pub fn into_map_for_write(self) -> Result<JsonMap<String, JsonValue>, String> {
        match self {
            SettingsRead::Ok(map) => Ok(map),
            SettingsRead::Missing => Ok(JsonMap::new()),
            // ⚠️ 这里**必须**是 Err。改成 `Ok(JsonMap::new())` 就是 T-083 丢数据的
            // 机制本身：损坏文件被当成空表，随后一次 config:set 把整份设置写没。
            // 反向验证跑过：改回去 `corrupt_file_refuses_overwrite` 与
            // `config_set_refuses_to_touch_corrupt_file` 立刻变红。
            SettingsRead::Corrupt(why) => Err(format!(
                "设置文件解析失败，拒绝覆盖以免清空已有配置：{why}"
            )),
        }
    }
}

/// 读整个设置表（带状态）。
///
/// `pub` 是给 `memory_organization.rs` 用的（T-082）：记忆整理调度器要读渲染层
/// persist 的 `wishfulclaw-settings`，必须跟 `settings:get` 走**同一个文件解析器**，
/// 否则两处对 legacy 格式的处理会分叉，表现是「设置页能改、调度器读不到」。
pub fn read_settings(data_dir: &Path) -> SettingsRead {
    let raw = match std::fs::read_to_string(settings_path(data_dir)) {
        Ok(raw) => raw,
        // 文件不存在是正常状态（首次启动），其它 IO 错误按损坏处理 ——
        // 权限不足 / 被独占锁住时也不该拿空表去覆盖。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return SettingsRead::Missing,
        Err(e) => return SettingsRead::Corrupt(format!("读取失败: {e}")),
    };

    match serde_json::from_str::<JsonValue>(strip_bom(&raw)) {
        Ok(JsonValue::Object(map)) => {
            // legacy：整个文件就是单个 `{ state, version }`，按 Electron 侧的做法搬到默认键下
            if map.contains_key("state") && !map.keys().any(|k| k == "providers") {
                let mut wrapped = JsonMap::new();
                wrapped.insert("__legacy__".to_string(), JsonValue::Object(map));
                SettingsRead::Ok(wrapped)
            } else {
                SettingsRead::Ok(map)
            }
        }
        Ok(_) => SettingsRead::Corrupt("顶层不是 JSON 对象".to_string()),
        Err(e) => SettingsRead::Corrupt(e.to_string()),
    }
}

/// 读整个设置表，拿不到给空表。**只读用途**，写路径见 `read_settings`。
pub fn read_settings_map(data_dir: &Path) -> JsonMap<String, JsonValue> {
    read_settings(data_dir).map_or_empty()
}

pub(crate) fn write_settings_map(data_dir: &Path, map: &JsonMap<String, JsonValue>) -> Result<(), String> {
    let path = settings_path(data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建设置目录失败: {e}"))?;
    }
    let text = serde_json::to_string_pretty(&JsonValue::Object(map.clone()))
        .map_err(|e| format!("序列化设置失败: {e}"))?;
    std::fs::write(&path, text).map_err(|e| format!("写设置失败: {e}"))
}

/// `settings:get` / `config:get`：参数是键名字符串，返回该键对应的值（没有则 null）。
pub(crate) fn read_settings_key(data_dir: &Path, args: &MpValue) -> JsonValue {
    let key = args.as_str().map(|s| s.to_string());
    let map = read_settings_map(data_dir);
    match key {
        Some(key) => map.get(&key).cloned().unwrap_or(JsonValue::Null),
        // 老调用方不传键，要整张表
        None => {
            if map.is_empty() {
                JsonValue::Null
            } else {
                JsonValue::Object(map)
            }
        }
    }
}

/// `settings:set` / `config:set`：参数是 `{ key, value }`，value 为 null 即删除该键。
///
/// ⚠️ 读用 `read_settings().into_map_for_write()`，**不能用 `read_settings_map()`**：
/// 后者把「文件损坏」塌成空表，而下一步就是拿这张空表覆盖整个文件 ——
/// 用户的全部设置会在一次 `config:set` 里消失（T-083 实测丢过 3 个键）。
pub(crate) fn write_settings(data_dir: &Path, args: &MpValue) -> Result<JsonValue, String> {
    let key = map_str(args, "key").ok_or("settings:set 缺 key")?;
    let value = map_get(args, "value").cloned().unwrap_or(MpValue::Nil);
    let mut map = read_settings(data_dir).into_map_for_write()?;
    if value.is_nil() {
        map.remove(&key);
    } else {
        map.insert(key, mp_to_json(&value));
    }
    if map.is_empty() {
        let path = settings_path(data_dir);
        let _ = std::fs::remove_file(path);
    } else {
        write_settings_map(data_dir, &map)?;
    }
    Ok(json!({ "success": true }))
}
