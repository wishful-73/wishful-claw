//! ai-provider 的**拆分存储**（T-239 从 `bridge.rs` 拆出）。
//!
//! 一个 provider 一个文件（`ai-provider/provider-<编码后的 id>.json`），外加一份
//! `index.json` 记顺序。为什么要拆成多文件而不是一个大 JSON：整个 provider 列表
//! 每次保存都整份重写，列表一大就变成「改一个模型重写 200KB」。
//!
//! 保留的行为约定：
//! - **文件名要跟前端写的完全一致** —— `encode_uri_component` 是 `encodeURIComponent`
//!   的等价实现，换一种编码方式就读不到已有配置。
//! - **删除是软删除**（改名加时间戳后缀），不做 `remove_file`：用户点错时文件还在。

use std::path::{Path, PathBuf};

use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use super::value::{map_get, mp_to_json, path_string};

// ───────────────────────── ai-provider 拆分存储 ─────────────────────────

const PROVIDER_DIRECTORY_NAME: &str = "ai-provider";
const PROVIDER_INDEX_FILE_NAME: &str = "index.json";
const PROVIDER_FILE_PREFIX: &str = "provider-";
const PROVIDER_FILE_SUFFIX: &str = ".json";
const PROVIDER_STORAGE_FORMAT_VERSION: u64 = 1;

/// `encodeURIComponent` 的等价实现：文件名要跟前端写的完全一致，否则读不到已有配置。
pub(crate) fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte);
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(crate) fn provider_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(PROVIDER_DIRECTORY_NAME)
}

pub(crate) fn provider_file(data_dir: &Path, provider_id: &str) -> PathBuf {
    provider_dir(data_dir).join(format!(
        "{PROVIDER_FILE_PREFIX}{}{PROVIDER_FILE_SUFFIX}",
        encode_uri_component(provider_id)
    ))
}

pub(crate) fn read_json_file(path: &Path) -> Option<JsonValue> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<JsonValue>(&raw).ok()
}

/// T-136：软删。把文件挪进 `ai-provider/.trash/<毫秒时间戳>/` 而不是物理删除。
///
/// 为什么必须这样：这个目录存的是用户的 API key，是全项目最难重建的数据。
/// 2026-11-07 一次误调用用 `remove_dir_all` 把 11 个 provider（5 个带 key）删光，
/// 不进回收站、无法恢复。删除动作必须有中间态。
///
/// 返回被移动到的路径；源文件不存在时返回 None。
pub(crate) fn soft_delete_provider_file(data_dir: &Path, path: &Path, stamp: u128) -> Option<PathBuf> {
    let name = path.file_name()?.to_str()?.to_string();
    let trash_dir = provider_dir(data_dir).join(".trash").join(stamp.to_string());
    std::fs::create_dir_all(&trash_dir).ok()?;
    let target = trash_dir.join(&name);
    std::fs::rename(path, &target).ok()?;
    Some(target)
}

/// 单个服务商文件里必须有 string 类型的 `id`，否则视为脏数据（同 Electron 侧 normalizeProvider）。
pub(crate) fn read_provider_file(path: &Path, expected_id: Option<&str>) -> Option<JsonValue> {
    let value = read_json_file(path)?;
    let JsonValue::Object(map) = &value else {
        return None;
    };
    let id = map.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    if let Some(expected) = expected_id {
        if expected != id {
            return None;
        }
    }
    Some(value)
}

/// 读不到任何服务商时返回 null —— 渲染层靠这个判断「还没配过」。
///
/// `pub(crate)` 是给 `image_generate.rs` 用的：生图要按同一份 provider store
/// 解析端点（当前对话的服务商优先），两边读同一份数据才不会出现
/// 「设置里配了、生图说没有」。
pub(crate) fn read_provider_store(data_dir: &Path) -> JsonValue {
    let dir = provider_dir(data_dir);

    if let Some(JsonValue::Object(index)) = read_json_file(&dir.join(PROVIDER_INDEX_FILE_NAME)) {
        let mut providers = Vec::new();
        if let Some(JsonValue::Array(ids)) = index.get("providerIds") {
            for id in ids.iter().filter_map(|v| v.as_str()) {
                if let Some(provider) = read_provider_file(&provider_file(data_dir, id), Some(id)) {
                    providers.push(provider);
                }
            }
        }
        let mut state = match index.get("state") {
            Some(JsonValue::Object(map)) => map.clone(),
            _ => JsonMap::new(),
        };
        state.insert("providers".to_string(), JsonValue::Array(providers));
        return json!({
            "state": JsonValue::Object(state),
            "version": index.get("version").cloned().unwrap_or(json!(0))
        });
    }

    // 没有 index 就扫目录兜底（前端曾直接写过 provider-*.json）
    let mut providers = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut paths: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| {
                        name.starts_with(PROVIDER_FILE_PREFIX) && name.ends_with(PROVIDER_FILE_SUFFIX)
                    })
                    .unwrap_or(false)
            })
            .collect();
        paths.sort();
        for path in paths {
            if let Some(provider) = read_provider_file(&path, None) {
                providers.push(provider);
            }
        }
    }

    if providers.is_empty() {
        return JsonValue::Null;
    }
    json!({ "state": { "providers": providers }, "version": 0 })
}

pub(crate) fn write_provider_store(data_dir: &Path, args: &MpValue) -> Result<JsonValue, String> {
    let value = map_get(args, "value").cloned().unwrap_or(MpValue::Nil);

    // T-136：清空改成软删，并且把「清空」和「参数缺失」彻底分开。
    //
    // 踩过的坑（2026-11-07）：原来的判据是 `value.is_nil()` 就 remove_dir_all。
    // 但渲染层正常写入是 `{ key, value }`，`value === undefined` 只在 removeItem 时出现；
    // 而任何**不带 value 字段**的调用（参数形状不对、上游漏传、探针写错）同样落成 Nil，
    // 结果一次误调就把整个目录连同用户的 API key 物理删光，回收站里都没有。
    // 这个目录里存的是项目里最难重建的数据，删除动作不能没有中间态。
    if value.is_nil() {
        return Err("missing provider store payload: value is required".into());
    }

    let value = mp_to_json(&value);
    let JsonValue::Object(persisted) = &value else {
        return Err("Invalid provider store payload".into());
    };
    let Some(JsonValue::Object(state)) = persisted.get("state") else {
        return Err("Invalid provider store payload".into());
    };

    // providers 拆成独立文件，其余字段进 index.json
    let mut metadata = state.clone();
    let providers = match metadata.remove("providers") {
        Some(JsonValue::Array(items)) => items,
        _ => Vec::new(),
    };

    let dir = provider_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建服务商目录失败: {e}"))?;

    let mut ids = Vec::new();
    let mut expected = Vec::new();
    for provider in providers {
        let JsonValue::Object(map) = &provider else {
            continue;
        };
        let Some(id) = map.get("id").and_then(|v| v.as_str()).map(|s| s.trim().to_string()) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let path = provider_file(data_dir, &id);
        let text = serde_json::to_string_pretty(&provider)
            .map_err(|e| format!("序列化服务商失败: {e}"))?;
        std::fs::write(&path, text).map_err(|e| format!("写服务商失败: {e}"))?;
        expected.push(path);
        ids.push(JsonValue::String(id));
    }

    let index = json!({
        "formatVersion": PROVIDER_STORAGE_FORMAT_VERSION,
        "providerIds": ids,
        "state": JsonValue::Object(metadata),
        "version": persisted.get("version").cloned().unwrap_or(json!(0))
    });
    let text = serde_json::to_string_pretty(&index).map_err(|e| format!("序列化索引失败: {e}"))?;
    std::fs::write(dir.join(PROVIDER_INDEX_FILE_NAME), text)
        .map_err(|e| format!("写索引失败: {e}"))?;

    // 清掉不再是权威来源的孤儿文件。
    //
    // T-136：这里原来是 `std::fs::remove_file(path)` 且用 `let _ =` 吞掉错误 ——
    // 只要某个 provider 因为 id 字段缺失 / 类型不对没能进 `expected`，就会被顺手物理删掉，
    // 连报错都没有。改成软删，理由同上。
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut trashed = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.filter_map(|entry| entry.ok()) {
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            let is_provider_file =
                name.starts_with(PROVIDER_FILE_PREFIX) && name.ends_with(PROVIDER_FILE_SUFFIX);
            if is_provider_file && !expected.contains(&path) {
                if let Some(target) = soft_delete_provider_file(data_dir, &path, stamp) {
                    trashed.push(path_string(&target));
                }
            }
        }
    }

    // T-136：写操作必须留痕。原来清空/删孤儿都不打日志，出事连时间点都查不出来。
    crate::log::log_from(
        "provider-store",
        &format!(
            "write dir={} kept={} trashed={}",
            path_string(&dir),
            ids.len(),
            trashed.len()
        ),
    );

    Ok(json!({ "success": true, "kept": ids.len(), "trashed": trashed }))
}
