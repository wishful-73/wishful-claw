//! `cron:fire` 的载荷构造。字段表**必须**与渲染层 `cron-events.ts` 的
//! `CronFiredEvent` 一一对应。

use serde_json::{json, Map as JsonMap, Value as JsonValue};

use super::schedule::field_of;

/// 把 worker 行里的一个字段搬到 payload 上（camelCase 键名）。
/// 缺失时显式写 `null` —— 见模块头的「payload 必须带全字段」。
fn copy_field(out: &mut JsonMap<String, JsonValue>, job: &JsonValue, key: &str, snake: &str) {
    let value = field_of(job, key, snake).cloned().unwrap_or(JsonValue::Null);
    out.insert(key.to_string(), value);
}

/// `cron:fire` 的载荷。字段表**必须**与 `cron-events.ts` 的 `CronFiredEvent` 一一对应。
///
/// `cron-runtime.ts:159` 的 `prepareRunEvent` **不查库**，直接用事件字段决定
/// 走哪条分支：缺 `outputMode` 会退化到 `new_session`，缺 `scope` 会被当成
/// `global`，缺 `projectId` 建出来的会话挂错项目。所以哪怕某个字段是 null，
/// 也要显式放进去 —— 那是「壳查过了，确实是空的」，不是「壳忘了传」。
pub fn build_fire_event(job: &JsonValue, fire_id: &str, fired_at: i64) -> JsonValue {
    let mut out = JsonMap::new();

    // 必填两个。jobId 缺失时调用方已经拒绝了，这里只是不 panic。
    out.insert(
        "jobId".into(),
        field_of(job, "jobId", "id")
            .cloned()
            .unwrap_or(JsonValue::Null),
    );
    out.insert("fireId".into(), json!(fire_id));
    out.insert("firedAt".into(), json!(fired_at));

    copy_field(&mut out, job, "sessionId", "session_id");
    copy_field(&mut out, job, "scope", "scope");
    copy_field(&mut out, job, "projectId", "project_id");
    copy_field(&mut out, job, "outputMode", "output_mode");
    copy_field(&mut out, job, "reuseSessionId", "reuse_session_id");
    copy_field(&mut out, job, "runMode", "run_mode");
    copy_field(&mut out, job, "name", "name");
    copy_field(&mut out, job, "prompt", "prompt");
    copy_field(&mut out, job, "agentId", "agent_id");
    copy_field(&mut out, job, "model", "model");
    copy_field(&mut out, job, "thinkingEnabled", "thinking_enabled");
    copy_field(&mut out, job, "reasoningEffort", "reasoning_effort");
    copy_field(&mut out, job, "workingFolder", "working_folder");
    copy_field(&mut out, job, "deliveryMode", "delivery_mode");
    copy_field(&mut out, job, "deliveryTarget", "delivery_target");
    copy_field(&mut out, job, "deleteAfterRun", "delete_after_run");
    copy_field(&mut out, job, "maxIterations", "max_iterations");
    copy_field(&mut out, job, "pluginId", "plugin_id");
    copy_field(&mut out, job, "pluginType", "plugin_type");
    copy_field(&mut out, job, "pluginChatId", "plugin_chat_id");

    // 库里没有 `ssh_connection_id` 这一列（`CronRow` 里没有，`SELECT *` 也不会有）。
    // 项目级的 SSH 连接由 `prepareRunEvent` 从 `project.sshConnectionId` 取，
    // 所以这里恒为 null 是**正确的**，不是漏传。
    out.insert("sshConnectionId".into(), JsonValue::Null);

    // 兜底默认值，与 `cron.rs::handle` 的 `cron:add` 保持同一口径：
    // 老数据里这几列可能是空串，空串会让渲染层的 `?? ` 兜不住（`''` 不是 nullish）。
    for (key, default) in [
        ("scope", "global"),
        ("outputMode", "new_session"),
        ("runMode", "background"),
        ("deliveryMode", "desktop"),
    ] {
        let is_blank = out
            .get(key)
            .map(|v| v.is_null() || v.as_str() == Some(""))
            .unwrap_or(true);
        if is_blank {
            out.insert(key.to_string(), json!(default));
        }
    }

    JsonValue::Object(out)
}
