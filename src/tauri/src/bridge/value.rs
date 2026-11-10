//! `MpValue` ⇄ `JsonValue` 与取值助手（T-239 从 `bridge.rs` 拆出）。
//!
//! 这一层回答的是「线上格式怎么换」：渲染层走 JSON、worker 走 MessagePack，
//! 桥必须两边都能翻译。**没有任何状态**，纯函数，最适合独立成模块。
//!
//! 注意 `mp_to_json` / `json_to_mp` 的 bin 段：二进制按 `{ __mpBin: base64 }`
//! 过桥，`api-shim.js` 的 `revive` 见到这个形状就还原成 `Uint8Array`。
//! 换编码方式前端直接拿不到二进制。

use std::path::Path;

use base64::Engine;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

// ───────────────────────── 小工具 ─────────────────────────

pub(crate) fn empty_map() -> MpValue {
    MpValue::Map(vec![])
}

pub(crate) fn map_get<'a>(value: &'a MpValue, key: &str) -> Option<&'a MpValue> {
    let MpValue::Map(entries) = value else {
        return None;
    };
    entries
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)
}

pub(crate) fn map_str(value: &MpValue, key: &str) -> Option<String> {
    map_get(value, key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

pub(crate) fn error_value(err: String) -> MpValue {
    MpValue::Map(vec![(MpValue::from("error"), MpValue::from(err))])
}

pub(crate) fn home_dir_string() -> String {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default()
}

pub(crate) fn path_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

// ───────────────────────── JSON ↔ MessagePack ─────────────────────────

/// 解前端送来的参数：`{ __mpBin }` 就是 MessagePack 字节，其余按 JSON 处理。
pub(crate) fn decode_args(payload: JsonValue) -> Result<MpValue, String> {
    if let JsonValue::Object(map) = &payload {
        if let Some(JsonValue::String(encoded)) = map.get("__mpBin") {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| format!("MessagePack base64 解码失败: {e}"))?;
            return rmpv::decode::read_value(&mut bytes.as_slice())
                .map_err(|e| format!("MessagePack 解码失败: {e}"));
        }
    }
    Ok(json_to_mp(&payload))
}

pub(crate) fn encode_mp(value: &MpValue) -> JsonValue {
    let mut buf = Vec::new();
    if rmpv::encode::write_value(&mut buf, value).is_err() {
        return json!({ "__mpBin": "" });
    }
    json!({ "__mpBin": base64::engine::general_purpose::STANDARD.encode(buf) })
}

pub fn json_to_mp(value: &JsonValue) -> MpValue {
    match value {
        JsonValue::Null => MpValue::Nil,
        JsonValue::Bool(b) => MpValue::Boolean(*b),
        JsonValue::Number(n) => {
            if let Some(u) = n.as_u64() {
                MpValue::from(u)
            } else if let Some(i) = n.as_i64() {
                MpValue::from(i)
            } else {
                MpValue::from(n.as_f64().unwrap_or(0.0))
            }
        }
        JsonValue::String(s) => MpValue::from(s.as_str()),
        JsonValue::Array(items) => MpValue::Array(items.iter().map(json_to_mp).collect()),
        JsonValue::Object(map) => MpValue::Map(
            map.iter()
                .map(|(k, v)| (MpValue::from(k.as_str()), json_to_mp(v)))
                .collect(),
        ),
    }
}

pub fn mp_to_json(value: &MpValue) -> JsonValue {
    match value {
        MpValue::Nil => JsonValue::Null,
        MpValue::Boolean(b) => json!(b),
        MpValue::Integer(i) => {
            if let Some(u) = i.as_u64() {
                json!(u)
            } else if let Some(n) = i.as_i64() {
                json!(n)
            } else {
                JsonValue::Null
            }
        }
        MpValue::F32(f) => json!(f),
        MpValue::F64(f) => json!(f),
        MpValue::String(s) => json!(s.as_str().unwrap_or_default()),
        // 二进制跨 JSON IPC 只能走 base64，shim 侧按 `__mpBin` 标记还原成 Uint8Array
        MpValue::Binary(bytes) => {
            json!({
                "__mpBin": base64::engine::general_purpose::STANDARD.encode(bytes)
            })
        }
        MpValue::Array(items) => JsonValue::Array(items.iter().map(mp_to_json).collect()),
        MpValue::Map(entries) => {
            let mut out = serde_json::Map::with_capacity(entries.len());
            for (k, v) in entries {
                let key = match k {
                    MpValue::String(s) => s.as_str().unwrap_or_default().to_string(),
                    other => format!("{other}"),
                };
                out.insert(key, mp_to_json(v));
            }
            JsonValue::Object(out)
        }
        _ => JsonValue::Null,
    }
}
