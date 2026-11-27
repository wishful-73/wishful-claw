//! 插件（extension）管理里壳侧要做的那几个动作（T-068 / t3-iter-2，2026-11-05）。
//!
//! ## 范围
//!
//! 只补**需要壳动手**的两条。其余 `extension:*` 通道（list / install / update / remove /
//! read-asset / storage-*）旧实现都是纯转发给 worker，本仓的 `THIN_FORWARDERS` 或兜底
//! 猜测已经能吃下，不属于缺口。
//!
//! | channel | 旧实现落点 | 为什么壳必须自己做 |
//! | --- | --- | --- |
//! | `extension:open-folder` | `extension-handlers.ts:127` | 先问 worker 要路径，再 `shell.openPath` —— 后半截是壳的能力 |
//! | `extension:aggregate-info` | `extension-handlers.ts:105` | 要读 `extension.json` 与 `extensions-sync.json` 两个文件，worker 没有等价方法 |
//!
//! ## 参数形状的一个坑
//!
//! 这两条在渲染层传的是**裸字符串 id**（`extension-store.ts:129` / `:173` 都是
//! `invoke(IPC.EXTENSION_*， id)`），而旧实现 handler 的签名写成 `string | { id?: string }`
//! 两种都收。壳这边必须同样两种都收 —— 只认对象的话，界面上点「打开文件夹」会拿到
//! 「缺少 id」，而代码看起来完全正常。

use std::path::Path;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, mp_to_json, AppState};
use crate::skills::resolve_path_outcome;

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub async fn handle(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "extension:open-folder" => Some(open_folder(state, args).await),
        "extension:aggregate-info" => Some(aggregate_info(state, args).await),
        _ => None,
    }
}

/// 从 `extension/resolve-path` 拿目录并交给系统打开。
///
/// 返回 `MutationResult`（`{ success, error? }`），照 `extension-store.ts:173` 的消费形状。
async fn open_folder(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let Some(id) = extension_id(args) else {
        return Ok(json!({ "success": false, "error": "缺少 id 参数" }));
    };

    let resolved = call_worker_public(
        &state.worker,
        "extension/resolve-path",
        MpValue::Map(vec![(MpValue::from("id"), MpValue::from(id))]),
    )
    .await?;

    // 与 `skills:open-folder` 共用同一份解析 —— 两个 worker 方法返回同一形状，
    // 各写一份判空逻辑迟早在其中一处漏掉。
    match resolve_path_outcome(&mp_to_json(&resolved)) {
        Ok(path) => Ok(open_resolved_path(&path)),
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

/// 把路径交给系统默认程序打开。
///
/// `open_path_value` 的语义照 Electron `shell.openPath`：**空串 = 成功**，
/// 非空 = 系统给出的错误文案。
fn open_resolved_path(path: &str) -> JsonValue {
    let opened = crate::bridge::open_path_value(&MpValue::Map(vec![(
        MpValue::from("path"),
        MpValue::from(path),
    )]));
    map_open_outcome(opened)
}

/// `shell.openPath` 结果 → `MutationResult`。
///
/// 抽成纯函数是为了让单测**打生产实现**（不再在测试里抄一遍映射）。
fn map_open_outcome(opened: Result<JsonValue, String>) -> JsonValue {
    match opened {
        // 壳自身出错（比如根本起不了进程）
        Err(error) => json!({ "success": false, "error": error }),
        Ok(value) => match value.as_str() {
            Some("") => json!({ "success": true }),
            Some(message) => json!({ "success": false, "error": message }),
            // 非字符串返回（理论上不会出现）按成功处理，与 skills 侧保持一致
            None => json!({ "success": true }),
        },
    }
}

/// 汇总某个插件声明的 MCP 资源与已同步状态。
///
/// 形状照 `extension-plugin-sync.ts:ExtensionAggregateInfo`：
///
/// ```json
/// {
///   "declared": { "mcpServers": 2 },
///   "synced": { "mcpServers": ["a", "b"], "syncedAt": 1730000000000 }
/// }
/// ```
///
/// 失败（插件不存在、manifest 读不出来）**不报错**，返回 `declared: 0, synced: null`
/// —— 旧实现那段也是这个策略：这个调用是界面上「详情」面板的补充信息，
/// 它失败不该让整个面板弹红条。
async fn aggregate_info(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let empty = json!({ "declared": { "mcpServers": 0 }, "synced": JsonValue::Null });

    let Some(id) = extension_id(args) else {
        return Ok(empty);
    };

    let resolved = match call_worker_public(
        &state.worker,
        "extension/resolve-path",
        MpValue::Map(vec![(MpValue::from("id"), MpValue::from(id.clone()))]),
    )
    .await
    {
        Ok(value) => value,
        // worker 挂了也不该让详情面板报错，明确落到空结果
        Err(error) => {
            crate::log::log_line(&format!(
                "extension:aggregate-info 取插件 `{id}` 路径失败: {error}"
            ));
            return Ok(empty);
        }
    };

    let Ok(root) = resolve_path_outcome(&mp_to_json(&resolved)) else {
        return Ok(empty);
    };

    let declared = count_declared_mcp_servers(Path::new(&root).join("extension.json").as_path());
    let synced = read_sync_record(&state.data_dir.join("extensions-sync.json"), &id);

    Ok(json!({
        "declared": { "mcpServers": declared },
        "synced": synced,
    }))
}

/// 数一下 `extension.json` 里声明了几个 MCP server。
///
/// 只数 `mcpServers` 对象的键数，**不解析具体内容** —— 旧实现那段
/// （`extension-plugin-sync.ts:readRawManifest` + `Object.keys(...).length`）也只做这件事。
/// 解析器只要求 `id` 是字符串，其余字段一律不校验：manifest 的完整校验在 worker 侧。
fn count_declared_mcp_servers(manifest_path: &Path) -> usize {
    let Ok(raw) = std::fs::read_to_string(manifest_path) else {
        return 0;
    };
    let Ok(manifest) = serde_json::from_str::<JsonValue>(&raw) else {
        return 0;
    };
    // manifest 连 id 都没有 ⇒ 不是合法清单，按「没声明」处理
    if manifest.get("id").and_then(|v| v.as_str()).is_none() {
        return 0;
    }
    manifest
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .map(|servers| servers.len())
        .unwrap_or(0)
}

/// 从 `extensions-sync.json` 里取某个插件的同步记录。
///
/// 整个文件读不出来、或者这个 id 没有记录，都返回 `null` —— 界面据此显示「尚未同步」。
/// **不能返回 `{}`**：那会被前端当成「同步过但什么都没同步」，语义完全不同。
fn read_sync_record(sync_path: &Path, id: &str) -> JsonValue {
    let Ok(raw) = std::fs::read_to_string(sync_path) else {
        return JsonValue::Null;
    };
    let Ok(state) = serde_json::from_str::<JsonValue>(&raw) else {
        return JsonValue::Null;
    };
    let Some(record) = state.get(id) else {
        return JsonValue::Null;
    };
    if !record.is_object() {
        return JsonValue::Null;
    }

    let servers = record
        .get("mcpServerIds")
        .and_then(|v| v.as_array())
        .map(|ids| {
            ids.iter()
                .filter_map(|v| v.as_str())
                .map(|s| JsonValue::String(s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    json!({
        "mcpServers": servers,
        "syncedAt": record.get("syncedAt").and_then(|v| v.as_i64()).unwrap_or(0),
    })
}

/// 取插件 id：裸字符串与 `{ id }` 两种形态都收。
///
/// 渲染层两条调用都是**裸字符串**（`invoke(channel, id)`），但旧实现签名允许对象形式，
/// 这里两种都兜住。空串 / 全空白一律当缺失 —— 拿空 id 去问 worker 只会拿到一个
/// 含糊的「找不到」。
fn extension_id(args: &MpValue) -> Option<String> {
    let id = match args {
        MpValue::String(s) => s.as_str().map(str::to_string),
        other => crate::bridge::map_str(other, "id"),
    };
    id.filter(|id| !id.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wishful-ext-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    // ───────────────────────── id 解析 ─────────────────────────

    /// 裸字符串与对象两种形态都要认 —— 渲染层用的是裸字符串。
    ///
    /// 反向验证点：只保留 `map_str(other, "id")` 分支，这条会红。
    #[test]
    fn id_accepts_bare_string_and_map() {
        let bare = MpValue::String("ext-1".into());
        assert_eq!(extension_id(&bare).as_deref(), Some("ext-1"));

        let mapped = MpValue::Map(vec![(MpValue::from("id"), MpValue::from("ext-2"))]);
        assert_eq!(extension_id(&mapped).as_deref(), Some("ext-2"));
    }

    /// 空 id 必须当缺失，不能带着空串去问 worker。
    #[test]
    fn empty_id_is_treated_as_missing() {
        assert_eq!(extension_id(&MpValue::Map(vec![])), None);
        assert_eq!(extension_id(&MpValue::String("".into())), None);
        assert_eq!(extension_id(&MpValue::String("   ".into())), None);
        assert_eq!(
            extension_id(&MpValue::Map(vec![(MpValue::from("id"), MpValue::from(""))])),
            None
        );
    }

    // ───────────────────────── open-folder 映射 ─────────────────────────

    /// `shell.openPath` 的约定：空串是成功，非空是错误文案。
    ///
    /// 这条锁的是「别把空串当失败」—— 反过来的话，每次点开文件夹都弹错误提示，
    /// 但文件夹其实已经打开了。
    #[test]
    fn open_path_outcome_maps_to_mutation_result() {
        let ok = map_open_outcome(Ok(JsonValue::String(String::new())));
        assert_eq!(ok.get("success").and_then(|v| v.as_bool()), Some(true));
        assert!(ok.get("error").is_none(), "成功时不该带 error 字段");

        let failed = map_open_outcome(Ok(JsonValue::String("路径不存在".to_string())));
        assert_eq!(failed.get("success").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(failed.get("error").and_then(|v| v.as_str()), Some("路径不存在"));

        let shell_error = map_open_outcome(Err("起不了进程".to_string()));
        assert_eq!(shell_error.get("success").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(shell_error.get("error").and_then(|v| v.as_str()), Some("起不了进程"));
    }

    // ───────────────────────── 清单计数 ─────────────────────────

    #[test]
    fn counts_declared_mcp_servers() {
        let dir = tmp_dir("manifest-count");
        let file = dir.join("extension.json");
        std::fs::write(
            &file,
            r#"{"id":"ext-1","mcpServers":{"a":{"command":"x"},"b":{"command":"y"}}}"#,
        )
        .unwrap();
        assert_eq!(count_declared_mcp_servers(&file), 2);
    }

    /// 没有 `mcpServers` 字段 ⇒ 0，不是报错。
    #[test]
    fn manifest_without_mcp_servers_counts_zero() {
        let dir = tmp_dir("manifest-none");
        let file = dir.join("extension.json");
        std::fs::write(&file, r#"{"id":"ext-1"}"#).unwrap();
        assert_eq!(count_declared_mcp_servers(&file), 0);
    }

    /// 文件不存在 / 内容损坏 / 缺 id ⇒ 一律 0。
    ///
    /// 缺 id 也算 0 这条与旧实现一致（`readRawManifest` 要求 `typeof parsed.id === 'string'`）：
    /// 一份没有 id 的清单不是本插件的清单，不能拿它的 mcpServers 去显示。
    #[test]
    fn unreadable_or_invalid_manifest_counts_zero() {
        let dir = tmp_dir("manifest-invalid");

        let missing = dir.join("nope.json");
        assert_eq!(count_declared_mcp_servers(&missing), 0);

        let broken = dir.join("broken.json");
        std::fs::write(&broken, "{not json").unwrap();
        assert_eq!(count_declared_mcp_servers(&broken), 0);

        let no_id = dir.join("no-id.json");
        std::fs::write(&no_id, r#"{"mcpServers":{"a":{}}}"#).unwrap();
        assert_eq!(count_declared_mcp_servers(&no_id), 0);
    }

    // ───────────────────────── 同步记录 ─────────────────────────

    /// 有记录 ⇒ 原样映射成 `{ mcpServers, syncedAt }`。
    #[test]
    fn sync_record_is_mapped() {
        let dir = tmp_dir("sync-ok");
        let file = dir.join("extensions-sync.json");
        std::fs::write(
            &file,
            r#"{"ext-1":{"mcpServerIds":["a","b"],"syncedAt":1730000000000}}"#,
        )
        .unwrap();

        let record = read_sync_record(&file, "ext-1");
        assert_eq!(
            record.get("mcpServers").and_then(|v| v.as_array()).map(|a| a.len()),
            Some(2)
        );
        assert_eq!(
            record.get("syncedAt").and_then(|v| v.as_i64()),
            Some(1730000000000)
        );
    }

    /// 没这个 id ⇒ **null**，不是 `{}`。
    ///
    /// 区别很实在：`null` 让界面显示「尚未同步」，`{}` 会让它显示「同步过 0 项」。
    /// 反向验证点：把 `JsonValue::Null` 换成 `json!({})`，这条会红。
    #[test]
    fn missing_sync_record_is_null_not_empty_object() {
        let dir = tmp_dir("sync-missing");
        let file = dir.join("extensions-sync.json");
        std::fs::write(&file, r#"{"other":{"mcpServerIds":["x"],"syncedAt":1}}"#).unwrap();

        let record = read_sync_record(&file, "ext-1");
        assert!(record.is_null(), "没记录必须是 null，实际是 {record}");
    }

    /// 文件不存在 / 损坏 / 记录不是对象 ⇒ 都是 null。
    #[test]
    fn unreadable_sync_state_is_null() {
        let dir = tmp_dir("sync-invalid");

        assert!(read_sync_record(&dir.join("absent.json"), "ext-1").is_null());

        let broken = dir.join("broken.json");
        std::fs::write(&broken, "not json").unwrap();
        assert!(read_sync_record(&broken, "ext-1").is_null());

        let scalar = dir.join("scalar.json");
        std::fs::write(&scalar, r#"{"ext-1":"oops"}"#).unwrap();
        assert!(read_sync_record(&scalar, "ext-1").is_null());
    }

    /// 记录里 `mcpServerIds` 混了非字符串 ⇒ 只取字符串部分，不整体丢弃。
    ///
    /// 这是「宁可少显示一个，也别整块空白」的选择；旧实现直接 spread 数组也会保留
    /// 垃圾值，但前端只拿它做长度/包含判断，过滤更安全。
    #[test]
    fn non_string_server_ids_are_filtered() {
        let dir = tmp_dir("sync-mixed");
        let file = dir.join("extensions-sync.json");
        std::fs::write(&file, r#"{"ext-1":{"mcpServerIds":["a",1,null],"syncedAt":5}}"#).unwrap();

        let record = read_sync_record(&file, "ext-1");
        let servers = record.get("mcpServers").and_then(|v| v.as_array()).unwrap();
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].as_str(), Some("a"));
    }
}
