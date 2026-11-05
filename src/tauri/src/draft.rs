//! 输入框草稿（`input-draft:*`，T-012）。
//!
//! ## 为什么必须在 Rust 侧做
//!
//! Electron 侧是**主进程本地文件**实现（`input-draft-handlers.ts`），
//! 数据落在 `<data_dir>/input-drafts.json`。而 `bridge.rs` 的 `THIN_FORWARDERS`
//! 曾经把 `input-draft:get/set/remove` 转发成 `input-draft/get` 给 worker ——
//! **worker 侧一个 `input-draft/*` 方法都没有**（已全仓核实）。
//!
//! 所以那三条映射是「看起来接上了、实际必然失败」。表现是：切会话回来草稿没了，
//! 而且不报错（走的是兜底放行）。现在改成真正的本地实现。
//!
//! ## 文件格式
//!
//! 沿用 Electron 的形状，**逐字一致**，这样两套壳指向同一个数据目录时草稿能互通：
//!
//! ```json
//! {
//!   "session:abc": {
//!     "draft": { "text": "...", "images": [], "skill": null, "selectedFiles": [] },
//!     "updatedAt": 1730000000000
//!   }
//! }
//! ```
//!
//! ## 写入必须原子
//!
//! 草稿是**高频、小体积**写：用户每敲几个字就可能触发一次。直接覆写原文件的话，
//! 崩在中途就是整份草稿库被截断 —— 所有会话的草稿一起没。所以走临时文件 + rename，
//! 与 Electron 侧 `writeDraftFile` 同一手法。

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::bridge::{json_to_mp, map_get, map_str};

const DRAFT_FILE_NAME: &str = "input-drafts.json";
/// 30 天。与 Electron 的 `CLEANUP_MAX_AGE_MS` 同值 —— 改了口径会出现
/// 「另一套壳把还在用的草稿清掉」。
const CLEANUP_MAX_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn draft_path(data_dir: &Path) -> PathBuf {
    data_dir.join(DRAFT_FILE_NAME)
}

/// 一条存储记录。`draft` 保留原始 JSON（不结构化成具体类型）：
/// 渲染层的 `InputDraftValue` 以后可能加字段，壳不该因为多一个字段就把它丢掉。
#[derive(Clone)]
struct Entry {
    draft: JsonMap<String, JsonValue>,
    updated_at: i64,
}

type DraftFile = BTreeMap<String, Entry>;

/// 把任意 JSON 值归一成 `InputDraftValue` 的四个字段。
///
/// 与 Electron `normalizeDraft` 逐条对应：类型不对就退回默认值，**不报错**。
/// 草稿格式坏了不值得让界面卡住 —— 大不了那一条草稿是空的。
fn normalize_draft(raw: &JsonMap<String, JsonValue>) -> JsonMap<String, JsonValue> {
    let text = raw
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let images = raw
        .get("images")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    let skill = match raw.get("skill") {
        Some(JsonValue::String(s)) => JsonValue::String(s.clone()),
        _ => JsonValue::Null,
    };
    let selected_files = raw
        .get("selectedFiles")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));

    let mut out = JsonMap::new();
    out.insert("text".into(), JsonValue::String(text));
    out.insert("images".into(), images);
    out.insert("skill".into(), skill);
    out.insert("selectedFiles".into(), selected_files);
    out
}

/// 读草稿库。**任何解析失败都退回空表**，与 Electron 的 `try/catch → {}` 一致：
/// 草稿文件坏掉不该阻断启动。
fn read_file(data_dir: &Path) -> DraftFile {
    let Ok(raw) = std::fs::read_to_string(draft_path(data_dir)) else {
        return DraftFile::new();
    };
    let Ok(JsonValue::Object(root)) = serde_json::from_str::<JsonValue>(&raw) else {
        return DraftFile::new();
    };
    let mut file = DraftFile::new();
    for (key, entry) in root {
        let JsonValue::Object(entry) = entry else {
            continue;
        };
        let Some(JsonValue::Object(draft)) = entry.get("draft") else {
            continue;
        };
        let updated_at = entry.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        file.insert(
            key,
            Entry {
                draft: normalize_draft(draft),
                updated_at,
            },
        );
    }
    file
}

/// 原子写入：临时文件 → rename。
///
/// 同目录下 rename 在 Windows 上是替换语义（不用先删目标），
/// 跨盘才会退化成复制 —— 临时文件与目标同目录，不会跨盘。
fn write_file(data_dir: &Path, file: &DraftFile) -> Result<(), String> {
    let path = draft_path(data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建草稿目录失败 {}: {e}", parent.display()))?;
    }

    let mut root = JsonMap::new();
    for (key, entry) in file {
        root.insert(
            key.clone(),
            json!({ "draft": entry.draft, "updatedAt": entry.updated_at }),
        );
    }
    let body = serde_json::to_string(&JsonValue::Object(root))
        .map_err(|e| format!("序列化草稿失败: {e}"))?;

    let tmp = path.with_extension("json.tmp");
    {
        let mut handle =
            std::fs::File::create(&tmp).map_err(|e| format!("写临时草稿失败: {e}"))?;
        handle
            .write_all(body.as_bytes())
            .map_err(|e| format!("写临时草稿失败: {e}"))?;
        // 必须 fsync：否则断电时 rename 可能先落盘、内容还在缓存里，
        // 结果是一个长度为 0 的草稿文件 —— 比没写更糟。
        handle
            .sync_all()
            .map_err(|e| format!("flush 临时草稿失败: {e}"))?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("替换草稿文件失败: {e}"))
}

fn has_content(draft: &JsonMap<String, JsonValue>) -> bool {
    let text_empty = draft
        .get("text")
        .and_then(|v| v.as_str())
        .map(|s| s.is_empty())
        .unwrap_or(true);
    let images_empty = draft
        .get("images")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true);
    let files_empty = draft
        .get("selectedFiles")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true);
    let skill_empty = draft.get("skill").map(|v| v.is_null()).unwrap_or(true);
    !(text_empty && images_empty && files_empty && skill_empty)
}

fn cleanup_expired(data_dir: &Path) -> usize {
    let mut file = read_file(data_dir);
    let cutoff = now_millis() - CLEANUP_MAX_AGE_MS;
    let before = file.len();
    file.retain(|_, entry| entry.updated_at >= cutoff);
    let removed = before - file.len();
    if removed > 0 {
        // 清不掉也不该让调用方失败：草稿过期清理是维护动作，不是业务动作。
        let _ = write_file(data_dir, &file);
    }
    removed
}

/// 处理 `input-draft:*`。返回 `None` 表示不是本模块的 channel。
///
/// 参数与返回值形状逐字对齐 `input-draft-handlers.ts`：
/// - `get`   → `InputDraftValue | null`
/// - `set`   → `{ success }`
/// - `remove`→ `{ success }`
/// - `list`  → `[{ draftKey, updatedAt }]`
/// - `cleanup` → `{ success, removed }`
pub fn handle(data_dir: &Path, channel: &str, args: &MpValue) -> Option<Result<MpValue, String>> {
    let result = match channel {
        "input-draft:get" => {
            let Some(key) = map_str(args, "draftKey").filter(|k| !k.is_empty()) else {
                return Some(Ok(rust_nil()));
            };
            match read_file(data_dir).get(&key) {
                Some(entry) => Ok(json_to_mp(&JsonValue::Object(entry.draft.clone()))),
                None => Ok(rust_nil()),
            }
        }
        "input-draft:set" => {
            let key = map_str(args, "draftKey").unwrap_or_default();
            let draft = match map_get(args, "draft") {
                Some(MpValue::Map(entries)) => {
                    // 走一遍 JSON 中继：参数是 MessagePack，归一化逻辑只写了一份在 JSON 上。
                    // 多这一次转换换来的是「与 read_file 共用同一条归一化路径」，不会再出现
                    // 「写进去的和读出来的形状不一致」。
                    match crate::bridge::mp_to_json(&MpValue::Map(entries.clone())) {
                        JsonValue::Object(map) => map,
                        _ => return Some(Ok(json_to_mp(&json!({ "success": false })))),
                    }
                }
                _ => return Some(Ok(json_to_mp(&json!({ "success": false })))),
            };
            if key.is_empty() {
                return Some(Ok(json_to_mp(&json!({ "success": false }))));
            }
            let normalized = normalize_draft(&draft);
            let mut file = read_file(data_dir);
            if has_content(&normalized) {
                file.insert(
                    key,
                    Entry {
                        draft: normalized,
                        updated_at: now_millis(),
                    },
                );
            } else {
                // 清空的输入框删除条目，而不是存一条空草稿 ——
                // 否则 `list` 会一直返回到期前都不该存在的键。
                file.remove(&key);
            }
            write_file(data_dir, &file).map(|_| json_to_mp(&json!({ "success": true })))
        }
        "input-draft:remove" => {
            let key = map_str(args, "draftKey").unwrap_or_default();
            if key.is_empty() {
                return Some(Ok(json_to_mp(&json!({ "success": false }))));
            }
            let mut file = read_file(data_dir);
            if file.remove(&key).is_some() {
                if let Err(e) = write_file(data_dir, &file) {
                    return Some(Err(e));
                }
            }
            Ok(json_to_mp(&json!({ "success": true })))
        }
        "input-draft:list" => {
            let items: Vec<JsonValue> = read_file(data_dir)
                .into_iter()
                .map(|(draft_key, entry)| {
                    json!({ "draftKey": draft_key, "updatedAt": entry.updated_at })
                })
                .collect();
            Ok(json_to_mp(&JsonValue::Array(items)))
        }
        "input-draft:cleanup" => {
            let removed = cleanup_expired(data_dir);
            Ok(json_to_mp(&json!({ "success": true, "removed": removed })))
        }
        _ => return None,
    };
    Some(result)
}

fn rust_nil() -> MpValue {
    MpValue::Nil
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wishful-draft-test-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn set_args(key: &str, text: &str) -> MpValue {
        let draft = json_to_mp(&json!({
            "text": text,
            "images": [],
            "skill": null,
            "selectedFiles": []
        }));
        // MessagePack 的 Map 是 (key, value) 对，顺序别写反 —— 写反了
        // `map_str` 取到的就是值而不是键，测试会以「set 失败」的形式暴露。
        MpValue::Map(vec![
            (MpValue::from("draftKey"), MpValue::from(key)),
            (MpValue::from("draft"), draft),
        ])
    }

    fn key_args(key: &str) -> MpValue {
        MpValue::Map(vec![(MpValue::from("draftKey"), MpValue::from(key))])
    }

    #[test]
    fn set_then_get_roundtrip() {
        let dir = temp_dir("roundtrip");
        handle(&dir, "input-draft:set", &set_args("session:a", "hello"))
            .unwrap()
            .unwrap();

        let got = handle(&dir, "input-draft:get", &key_args("session:a"))
            .unwrap()
            .unwrap();
        let json_value = crate::bridge::mp_to_json(&got);
        assert_eq!(json_value["text"], "hello");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_draft_removes_entry() {
        let dir = temp_dir("empty");
        handle(&dir, "input-draft:set", &set_args("session:b", "x"))
            .unwrap()
            .unwrap();
        handle(&dir, "input-draft:set", &set_args("session:b", ""))
            .unwrap()
            .unwrap();

        let list = handle(&dir, "input-draft:list", &MpValue::Nil)
            .unwrap()
            .unwrap();
        let json_value = crate::bridge::mp_to_json(&list);
        assert_eq!(json_value.as_array().unwrap().len(), 0, "清空后不该留下条目");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_removes_stale_entries() {
        let dir = temp_dir("cleanup");
        let mut file = DraftFile::new();
        file.insert(
            "old".into(),
            Entry {
                draft: normalize_draft(&JsonMap::new()),
                updated_at: now_millis() - CLEANUP_MAX_AGE_MS - 1000,
            },
        );
        file.insert(
            "fresh".into(),
            Entry {
                draft: normalize_draft(&JsonMap::new()),
                updated_at: now_millis(),
            },
        );
        write_file(&dir, &file).unwrap();

        let out = handle(&dir, "input-draft:cleanup", &MpValue::Nil).unwrap().unwrap();
        let json_value = crate::bridge::mp_to_json(&out);
        assert_eq!(json_value["removed"], 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_channel_returns_none() {
        let dir = temp_dir("unknown");
        assert!(handle(&dir, "input-draft:nope", &MpValue::Nil).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
