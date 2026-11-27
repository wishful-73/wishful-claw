//! Agent 文件变更集通道（T-075 / t3-iter-2，2026-11-05）。
//!
//! ## 为什么需要它
//!
//! 渲染层有四条 `agent:changes:*` 全部是真调用（`run-changes-slice.ts:35/61/84`、
//! `change-summary-utils.ts:69`、`file-change-diff.tsx:182`），壳侧原来只映射了一条
//! 而且**映射到了不存在的方法**：
//!
//! | 通道 | 壳原来的落点 | worker 真实方法 |
//! |---|---|---|
//! | `agent:changes:list-session` | `agent/changes-list-session` ❌ | `agent-changes/list-session-hydrated` |
//! | `agent:changes:get` | 无 | `agent-changes/get-hydrated` |
//! | `agent:changes:diff-content` | 无 → 兜底猜 `agent/changes-diff-content` ❌ | `agent-changes/diff-local` |
//! | `agent:changes:undo-file` | 无 → 兜底 ❌ | 壳编排（get + rollback） |
//! | `agent:changes:undo-run` | 无 → 兜底 ❌ | 壳编排（get + 逐个 rollback） |
//!
//! ## `agent:changes:get`（2026-11-09 补）
//!
//! 旧实现有这条（`agent-change-handlers.ts:29`），本仓漏了。2026-11-09 对旧实现
//! 221 个注册通道做全量运行时探测时发现：本仓回「壳侧没有实现（兜底猜成
//! `agent/changes-get`，worker 不认识）」，而旧实现是通的。纯转发，补上即可。
//!
//! 前两条转发错名字必失败；后两条根本没人接。表现是**变更卡片右侧的 diff 打不开、
//! 「撤销这一个文件 / 撤销整轮」点了没反应**，而且不弹错（调用方 catch 后静默）。
//!
//! ## 语义照抄旧实现（`src/main/ipc/agent-change-handlers.ts`）
//!
//! - `list-session` / `diff-content`：**原样透传** worker 的返回，不做形状加工。
//! - `undo-file`：先 `get-hydrated` 拿到变更集，按 `changeId` 找到那一条，
//!   再把**整个 change 对象**交给 `rollback-local-change`（worker 要的就是整棵）。
//! - `undo-run`：拿到变更集后**倒序**遍历，只处理 `status == "open"` 的条目
//!   （已回滚过的跳过），逐个 rollback 并汇总成功/失败数。
//!
//! 失败一律走 `{ error }` 字段而不是抛 `Err` —— 和旧实现的 `catch { return { error } }` 一致，
//! 调用方 `isAgentChangeError(result)` 就是按这个字段判的。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, map_str, mp_to_json, AppState};

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub async fn handle(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "agent:changes:list-session" => Some(list_session(state, args).await),
        "agent:changes:get" => Some(get(state, args).await),
        "agent:changes:diff-content" => Some(diff_content(state, args).await),
        "agent:changes:undo-file" => Some(undo_file(state, args).await),
        "agent:changes:undo-run" => Some(undo_run(state, args).await),
        _ => None,
    }
}

// ─────────────────────────── worker 调用小工具 ───────────────────────────

/// 组一个只含字符串字段的 MessagePack 对象。
///
/// worker 侧一律按对象取参数（`JsonHelpers.GetString`），标量会被 `call_worker_mp`
/// 兜一层 `{ value: ... }`，那不是这里想要的形状。
fn mp_object(entries: &[(&str, &str)]) -> MpValue {
    MpValue::Map(
        entries
            .iter()
            .map(|(k, v)| (MpValue::from(*k), MpValue::from(*v)))
            .collect(),
    )
}

/// 调 worker 并把错误折成 `{ error }`（对齐旧实现 `catch { return { error } }`）。
async fn call(worker: &crate::worker::Worker, method: &str, params: MpValue) -> JsonValue {
    match call_worker_public(worker, method, params).await {
        Ok(value) => mp_to_json(&value),
        Err(error) => json!({ "error": error }),
    }
}

/// 只在测试里用：生产路径直接取 `error` 的**文本**往上传，
/// 不然用户看到的永远是笼统的「找不到」。
#[cfg(test)]
fn is_error(value: &JsonValue) -> bool {
    value.get("error").and_then(|e| e.as_str()).is_some()
}

/// 取 `{ changeSet: {...} }` 里的变更集本体；没有就是 `null`。
fn change_set_of(response: &JsonValue) -> Option<&JsonValue> {
    match response.get("changeSet") {
        Some(value) if !value.is_null() => Some(value),
        _ => None,
    }
}

// ─────────────────────────── 四个通道 ───────────────────────────

async fn list_session(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let session_id = map_str(args, "sessionId").unwrap_or_default();
    Ok(call(
        &state.worker,
        "agent-changes/list-session-hydrated",
        mp_object(&[("sessionId", &session_id)]),
    )
    .await)
}

/// 按 `runId` 取整轮变更集。
///
/// 旧实现 `agent-change-handlers.ts:29` 有这条，本仓此前漏了 —— 渲染层
/// `run-changes-slice.ts` 的「重新拉取这一轮变更」走它，缺了就只能回落到
/// 会话级的 `list-session`，多轮下来变更卡片会张冠李戴。
async fn get(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let run_id = map_str(args, "runId").unwrap_or_default();
    Ok(call(
        &state.worker,
        "agent-changes/get-hydrated",
        mp_object(&[("runId", &run_id)]),
    )
    .await)
}

async fn diff_content(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let run_id = map_str(args, "runId").unwrap_or_default();
    let change_id = map_str(args, "changeId").unwrap_or_default();
    Ok(call(
        &state.worker,
        "agent-changes/diff-local",
        mp_object(&[("runId", &run_id), ("changeId", &change_id)]),
    )
    .await)
}

async fn undo_file(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let run_id = map_str(args, "runId").unwrap_or_default();
    let change_id = map_str(args, "changeId").unwrap_or_default();

    let fetched = call(
        &state.worker,
        "agent-changes/get-hydrated",
        mp_object(&[("runId", &run_id)]),
    )
    .await;

    // worker 自己炸了的话，必须把**它的话**原样交出去。否则会掉进下面「找不到变更」
    // 的分支，用户看到「Change not found」去翻文件，其实是 RPC 断了 ——
    // 排查方向从一开始就被带偏。旧实现 `catch` 里也是直接回抛 error。
    if let Some(reason) = fetched.get("error").and_then(|e| e.as_str()) {
        return Ok(json!({ "success": false, "error": reason }));
    }

    let Some(change) = pick_change(&fetched, &change_id) else {
        // 两种失败分开报：旧实现也是分开的，用户才知道是「这一轮没有记录」
        // 还是「这一轮有记录但这一条不在了」。
        return Ok(match change_set_of(&fetched) {
            Some(_) => json!({ "success": false, "error": "Change not found" }),
            None => json!({ "success": false, "error": "Change set not found" }),
        });
    };

    let params = MpValue::Map(vec![(MpValue::from("change"), json_to_mp_local(&change))]);
    Ok(call(&state.worker, "agent-changes/rollback-local-change", params).await)
}

async fn undo_run(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let run_id = map_str(args, "runId").unwrap_or_default();

    let fetched = call(
        &state.worker,
        "agent-changes/get-hydrated",
        mp_object(&[("runId", &run_id)]),
    )
    .await;

    // 同 `undo_file`：worker 报错不能被说成「没有变更集」。
    if let Some(reason) = fetched.get("error").and_then(|e| e.as_str()) {
        return Ok(json!({ "success": false, "error": reason }));
    }

    let Some(change_set) = change_set_of(&fetched) else {
        return Ok(json!({ "success": false, "error": "Change set not found" }));
    };

    let targets = open_changes_reversed(change_set);
    let mut outcomes = Vec::with_capacity(targets.len());
    for change in &targets {
        let params = MpValue::Map(vec![(MpValue::from("change"), json_to_mp_local(change))]);
        let result = call(&state.worker, "agent-changes/rollback-local-change", params).await;
        outcomes.push(result);
    }

    Ok(summarize_undo(&targets, &outcomes))
}

// ─────────────────────────── 纯逻辑（可测） ───────────────────────────

/// 从 `{ changeSet: { changes: [...] } }` 里按 id 找那一条。
fn pick_change(response: &JsonValue, change_id: &str) -> Option<JsonValue> {
    let change_set = change_set_of(response)?;
    change_set
        .get("changes")?
        .as_array()?
        .iter()
        .find(|c| c.get("id").and_then(|id| id.as_str()) == Some(change_id))
        .cloned()
}

/// 待回滚的变更：**倒序**且只要 `status == "open"`。
///
/// 倒序是旧实现的语义（`[...changes].reverse()`）：同一文件被改多次时，
/// 从最后一次往回退才不会互相覆盖。
fn open_changes_reversed(change_set: &JsonValue) -> Vec<JsonValue> {
    let Some(changes) = change_set.get("changes").and_then(|c| c.as_array()) else {
        return Vec::new();
    };
    changes
        .iter()
        .filter(|c| c.get("status").and_then(|s| s.as_str()) == Some("open"))
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .cloned()
        .collect()
}

/// 按旧实现的形状汇总：`{ success, revertedCount, failureCount, failures[] }`。
///
/// `success` 判据是 **`failureCount == 0`**，不是「至少成功一个」——
/// 旧实现 `success: failureCount === 0`。差一个都会让界面显示「已全部撤销」。
fn summarize_undo(targets: &[JsonValue], outcomes: &[JsonValue]) -> JsonValue {
    let mut reverted = 0usize;
    let mut failures = Vec::new();

    for (change, outcome) in targets.iter().zip(outcomes.iter()) {
        let ok = outcome.get("success").and_then(|s| s.as_bool()) == Some(true)
            && outcome.get("reverted").and_then(|r| r.as_bool()) == Some(true);
        if ok {
            reverted += 1;
            continue;
        }
        let reason = outcome
            .get("reason")
            .and_then(|r| r.as_str())
            .or_else(|| outcome.get("error").and_then(|e| e.as_str()))
            .unwrap_or("Unknown error");
        failures.push(json!({
            "changeId": change.get("id").cloned().unwrap_or(JsonValue::Null),
            "filePath": change.get("filePath").cloned().unwrap_or(JsonValue::Null),
            "reason": reason,
        }));
    }

    json!({
        "success": failures.is_empty(),
        "revertedCount": reverted,
        "failureCount": failures.len(),
        "failures": failures,
    })
}

/// JSON → MessagePack，只为把 `change` 整棵交给 worker。
///
/// 不能复用 `bridge::json_to_mp` —— 那是 `pub` 的，但这里要的是**同一份实现**，
/// 所以直接调它，避免两份编码逻辑走偏。
fn json_to_mp_local(value: &JsonValue) -> MpValue {
    crate::bridge::json_to_mp(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change_set() -> JsonValue {
        json!({
            "changes": [
                { "id": "a", "filePath": "a.txt", "status": "open" },
                { "id": "b", "filePath": "b.txt", "status": "reverted" },
                { "id": "c", "filePath": "c.txt", "status": "open" }
            ]
        })
    }

    #[test]
    fn pick_change_finds_by_id_and_ignores_status() {
        let response = json!({ "success": true, "changeSet": change_set() });
        let found = pick_change(&response, "b").expect("b 必须找得到（reverted 也算存在）");
        assert_eq!(found["filePath"], "b.txt");

        assert!(pick_change(&response, "zzz").is_none());
    }

    #[test]
    fn pick_change_returns_none_when_change_set_missing() {
        // `{ changeSet: null }` 与干脆没有这个键，都必须判成「没有变更集」
        assert!(pick_change(&json!({ "success": true, "changeSet": null }), "a").is_none());
        assert!(pick_change(&json!({ "success": true }), "a").is_none());
        // worker 报错时也不该编出一个 change
        assert!(pick_change(&json!({ "error": "boom" }), "a").is_none());
    }

    #[test]
    fn open_changes_are_reversed_and_filtered() {
        let targets = open_changes_reversed(&change_set());
        let ids: Vec<&str> = targets
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect();
        // 倒序 + 跳过 reverted：c 在前，a 在后，b 不在
        assert_eq!(ids, vec!["c", "a"]);
    }

    #[test]
    fn open_changes_empty_when_no_changes_key() {
        assert!(open_changes_reversed(&json!({})).is_empty());
        assert!(open_changes_reversed(&json!({ "changes": [] })).is_empty());
    }

    #[test]
    fn summarize_counts_only_really_reverted() {
        let targets = open_changes_reversed(&change_set());
        // 第一项（c）成功；第二项（a）worker 回了 success 但 reverted=false
        let outcomes = vec![
            json!({ "success": true, "reverted": true }),
            json!({ "success": true, "reverted": false, "reason": "文件已不存在" }),
        ];
        let summary = summarize_undo(&targets, &outcomes);

        assert_eq!(summary["revertedCount"], 1);
        assert_eq!(summary["failureCount"], 1);
        assert_eq!(summary["success"], false, "有一条失败就必须是 false");
        assert_eq!(summary["failures"][0]["changeId"], "a");
        assert_eq!(summary["failures"][0]["filePath"], "a.txt");
        assert_eq!(summary["failures"][0]["reason"], "文件已不存在");
    }

    #[test]
    fn summarize_uses_error_when_reason_absent() {
        let targets = open_changes_reversed(&change_set());
        let outcomes = vec![
            json!({ "success": false, "error": "worker 炸了" }),
            json!({ "success": false }),
        ];
        let summary = summarize_undo(&targets, &outcomes);
        assert_eq!(summary["failures"][0]["reason"], "worker 炸了");
        // 两个都没有就落到兜底文案，不能是 null
        assert_eq!(summary["failures"][1]["reason"], "Unknown error");
    }

    #[test]
    fn summarize_all_reverted_is_success() {
        let targets = open_changes_reversed(&change_set());
        let outcomes = vec![
            json!({ "success": true, "reverted": true }),
            json!({ "success": true, "reverted": true }),
        ];
        let summary = summarize_undo(&targets, &outcomes);
        assert_eq!(summary["success"], true);
        assert_eq!(summary["revertedCount"], 2);
        assert_eq!(summary["failureCount"], 0);
        assert_eq!(summary["failures"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn mp_object_shape_is_flat_map() {
        let value = mp_object(&[("sessionId", "s1"), ("runId", "r1")]);
        let MpValue::Map(entries) = value else {
            panic!("必须是 Map");
        };
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].0.as_str(), Some("sessionId"));
        assert_eq!(entries[0].1.as_str(), Some("s1"));
    }

    #[test]
    fn error_detection_matches_renderer_judgement() {
        // 渲染层 `isAgentChangeError` 判的就是 "object 且 error 是 string"
        assert!(is_error(&json!({ "error": "boom" })));
        assert!(!is_error(&json!({ "success": true })));
        assert!(!is_error(&json!({ "error": null })));
        assert!(!is_error(&JsonValue::Null));
    }
}
