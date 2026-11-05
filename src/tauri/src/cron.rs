//! 定时任务（`cron:*`，T-013）—— **数据库半边**。
//!
//! ## 范围交代（重要，别当成"已完整实现"）
//!
//! Electron 侧的 cron 是一整套调度引擎：`node-cron` + `setTimeout/setInterval` +
//! 内存 Map 状态 + 触发时往渲染层推 `cron:fire`。那部分**本模块没有实现**。
//!
//! 本模块只做「数据能读能改」：
//!
//! | channel | 处理方式 | 状态 |
//! |---|---|---|
//! | `cron:list` | `db/crons-list` + 行→对象还原 | ✅ |
//! | `cron:toggle` | `db/crons-toggle` | ✅ |
//! | `cron:delete` | `db/crons-delete` | ✅ |
//! | `cron:add` | `db/crons-create` | ✅ |
//! | `cron:update` | `db/crons-update` | ✅ |
//! | `cron:run-now` | 需要调度器 | ❌ 明确报错 |
//! | `cron:run-complete` | 需要运行锁 | ❌ 明确报错 |
//! | `cron:runs` / `cron:run-detail` / `cron:abort-run` | 未核实 worker 方法 | ❌ 明确报错 |
//!
//! **为什么先做这半边**：不做的话，自动化页连「列出已有任务」都做不到，等于整页空白。
//! 做了之后页面能正常显示、能开关、能删，只是**到点不会自动触发**。
//! 未实现的通道**明确报错**而不是静默—— 按 T-009 的口径，静默坏比报错难查得多。
//!
//! ## 一个必须做的转换：`schedule_json` → `schedule`
//!
//! worker 把 schedule 存成 JSON **字符串**（`schedule_json`），而渲染层
//! `cron-job-view.ts:58` 的判断是 `if (typeof record.id !== 'string' || !record.schedule) return null`
//! —— `schedule` 必须是**对象**。直接转发 `db/crons-list` 的原始行，
//! 每一行都会被 `asCronJob` 丢成 `null`，自动化页看起来就是「一条任务都没有」。
//!
//! 这就是「转发就行」和「真的能用」的差别。

use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::bridge::{call_worker_public, json_to_mp, map_get, map_str, mp_to_json};

/// worker 方法集合（已在 `DbCronTools.cs` 核实存在）。
const M_LIST: &str = "db/crons-list";
const M_GET: &str = "db/crons-get";
const M_CREATE: &str = "db/crons-create";
const M_UPDATE: &str = "db/crons-update";
const M_DELETE: &str = "db/crons-delete";
const M_TOGGLE: &str = "db/crons-toggle";

/// 尚未实现的通道 → 给用户的说明。
///
/// 集中列在这里而不是散落在 match 分支里，是为了让「还差什么」在源码里一眼可见，
/// 不需要读完整个文件才知道范围。
const UNIMPLEMENTED: &[(&str, &str)] = &[
    (
        "cron:run-now",
        "立即执行需要调度器（Electron 侧由 node-cron + 运行锁实现），Tauri 壳尚未实现",
    ),
    (
        "cron:run-complete",
        "运行完成回执需要运行锁，Tauri 壳尚未实现",
    ),
    ("cron:runs", "运行历史读取尚未实现"),
    ("cron:run-detail", "运行详情读取尚未实现"),
    ("cron:abort-run", "中止运行需要调度器，Tauri 壳尚未实现"),
    ("cron:run:create", "运行记录创建尚未实现"),
    ("cron:run:update", "运行记录更新尚未实现"),
    ("cron:run-log:append", "运行日志追加尚未实现"),
    ("cron:run-messages:replace", "运行消息替换尚未实现"),
];

/// worker 行（snake_case）→ 渲染层对象（camelCase + `schedule` 对象）。
///
/// 只做**必要**的字段映射，不做完整 40 字段还原：
/// 渲染层 `asCronJob` 的每一个取值点都写了 `record.xxx ?? record.xxx_yyy` 的兜底，
/// 而 worker 返回的就是 snake_case，所以**原样带过去它也能读**。
/// 唯一不能原样带的是 `schedule_json` —— 它是字符串，`asCronJob` 要求对象。
fn row_to_job(row: &JsonValue) -> JsonValue {
    let JsonValue::Object(map) = row else {
        return row.clone();
    };

    let mut out: JsonMap<String, JsonValue> = map.clone();

    // `schedule_json` 可能是字符串，也可能已经被 worker 反序列化成对象；
    // 两种都要接住，不能假设其中一种。
    if let Some(raw) = map.get("schedule_json").or_else(|| map.get("scheduleJson")) {
        let parsed = match raw {
            JsonValue::String(text) => serde_json::from_str::<JsonValue>(text).ok(),
            other if other.is_object() => Some(other.clone()),
            _ => None,
        };
        match parsed {
            Some(schedule) => {
                out.insert("schedule".into(), schedule.clone());
                out.insert("scheduleJson".into(), schedule);
            }
            None => {
                // 解析不出来时给一个**合法但不会误触发**的占位：
                // 渲染层拿到 `{}` 不会崩（`!record.schedule` 对 `{}` 为假），
                // 界面上表现为「调度规则看不懂」，而不是整条任务消失。
                out.insert("schedule".into(), JsonValue::Object(JsonMap::new()));
            }
        }
    }
    // `out` 是 Map，函数返回 Value —— 必须显式包一层。
    JsonValue::Object(out)
}

/// 旧的 `schedule` 字段 → `schedule_json`，与 Electron `dbPatchFromCronPatch` 同口径。
fn patch_to_db(patch: &JsonValue) -> JsonValue {
    let JsonValue::Object(map) = patch else {
        return patch.clone();
    };
    let mut out = map.clone();
    if let Some(schedule) = map.get("schedule").cloned() {
        out.insert("scheduleJson".into(), schedule);
        out.remove("schedule");
    }
    JsonValue::Object(out)
}

fn error_then(out: JsonValue) -> JsonValue {
    // Electron 侧出错返回的是 `{ error }`，渲染层靠这个字段判断失败。
    // 这里的 `error_then` 只是把「成功/失败同形」统一成对象，便于下面拼装。
    out
}

/// `cron:list` 的实现。
async fn list(worker: &crate::worker::Worker, args: &MpValue) -> Result<JsonValue, String> {
    let include_deleted = map_get(args, "includeDeleted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let enabled_only = map_get(args, "enabledOnly")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let session_id = map_str(args, "sessionId");

    let params = json_to_mp(&json!({
        "includeDeleted": include_deleted,
        "enabledOnly": enabled_only
    }));
    let raw = call_worker_public(worker, M_LIST, params).await?;
    let rows = mp_to_json(&raw);

    let items: Vec<JsonValue> = match rows {
        JsonValue::Array(rows) => rows.iter().map(row_to_job).collect(),
        // worker 返回非数组（理论上不该发生）时返回空表而不是报错：
        // 自动化页拿到空表只是「没有任务」，比整页报错体面。
        _ => Vec::new(),
    };

    let filtered: Vec<JsonValue> = items
        .into_iter()
        .filter(|job| match &session_id {
            Some(sid) => job.get("sessionId").or_else(|| job.get("session_id"))
                .and_then(|v| v.as_str()) == Some(sid.as_str()),
            None => true,
        })
        .collect();

    Ok(JsonValue::Array(filtered))
}

async fn get_job(worker: &crate::worker::Worker, id: &str) -> Result<Option<JsonValue>, String> {
    let raw = call_worker_public(
        worker,
        M_GET,
        json_to_mp(&json!({ "id": id, "includeDeleted": true })),
    )
    .await?;
    let value = mp_to_json(&raw);
    if value.get("success").and_then(|v| v.as_bool()) == Some(false) {
        return Ok(None);
    }
    Ok(value.get("cron").map(row_to_job))
}

pub async fn handle(
    worker: &crate::worker::Worker,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "cron:list" => Some(list(worker, args).await),

        "cron:toggle" => {
            let job_id = map_str(args, "jobId").or_else(|| map_str(args, "id"));
            let enabled = map_get(args, "enabled").and_then(|v| v.as_bool());
            let (Some(job_id), Some(enabled)) = (job_id, enabled) else {
                return Some(Ok(error_then(json!({ "error": "jobId and enabled are required" }))));
            };
            let result = call_worker_public(
                worker,
                M_TOGGLE,
                json_to_mp(&json!({ "id": job_id, "enabled": enabled })),
            )
            .await
            .map(|v| mp_to_json(&v));
            Some(match result {
                Ok(value) => {
                    if value.get("success").and_then(|v| v.as_bool()) == Some(false) {
                        Ok(value)
                    } else {
                        Ok(json!({ "success": true, "jobId": job_id, "enabled": enabled }))
                    }
                }
                Err(e) => Ok(json!({ "error": e })),
            })
        }

        "cron:delete" => {
            let job_id = map_str(args, "jobId").or_else(|| map_str(args, "id"));
            let Some(job_id) = job_id else {
                return Some(Ok(json!({ "error": "jobId is required" })));
            };
            let result = call_worker_public(
                worker,
                M_DELETE,
                json_to_mp(&json!({ "id": job_id })),
            )
            .await
            .map(|v| mp_to_json(&v));
            Some(match result {
                Ok(value) => {
                    if value.get("success").and_then(|v| v.as_bool()) == Some(false) {
                        Ok(value)
                    } else {
                        Ok(json!({ "success": true, "jobId": job_id }))
                    }
                }
                Err(e) => Ok(json!({ "error": e })),
            })
        }

        "cron:add" => {
            let name = map_str(args, "name").or_else(|| map_str(args, "title"));
            let prompt = map_str(args, "prompt");
            let schedule = map_get(args, "schedule").map(mp_to_json);
            let (Some(name), Some(prompt), Some(schedule)) = (name, prompt, schedule) else {
                return Some(Ok(json!({
                    "error": "name (or title), prompt, schedule are required"
                })));
            };
            if !schedule.is_object() {
                return Some(Ok(json!({ "error": "schedule must be an object" })));
            }

            // worker 要求 `scheduleJson` 是**字符串**（见 `CronEntity.ScheduleJson`），
            // 传对象进去要么被拒、要么被转成 "[object Object]"。
            let schedule_json = serde_json::to_string(&schedule)
                .map_err(|e| format!("序列化 schedule 失败: {e}"));
            let schedule_json = match schedule_json {
                Ok(s) => s,
                Err(e) => return Some(Ok(json!({ "error": e }))),
            };

            let job_id = generate_id();
            let now = now_millis();
            let mut params = JsonMap::new();
            params.insert("id".into(), json!(job_id));
            params.insert("name".into(), json!(name));
            params.insert("prompt".into(), json!(prompt));
            params.insert("scheduleJson".into(), json!(schedule_json));
            // 其余字段按 Electron `toDbArgs` 的默认值补齐 —— worker 的列有默认值，
            // 但不显式给会和 Electron 侧产生「同一条任务两种样子」。
            for key in [
                "sessionId", "scope", "projectId", "outputMode", "reuseSessionId", "runMode",
                "agentId", "model", "thinkingEnabled", "reasoningEffort", "workingFolder",
                "deliveryMode", "deliveryTarget", "pluginId", "pluginType", "pluginChatId",
            ] {
                if let Some(value) = map_get(args, key) {
                    params.insert(key.to_string(), mp_to_json(value));
                }
            }
            // 用 `or_insert_with(String::new …)` 写不出来的地方一律显式 `contains_key`：
            // `entry("x".into())` 在 `Map<String, Value>` 上有多个可行转换，编译器推不出来。
            let defaults: [(&str, JsonValue); 7] = [
                ("scope", json!("global")),
                ("outputMode", json!("new_session")),
                ("runMode", json!("background")),
                ("deliveryMode", json!("desktop")),
                // `at` 型默认执行后删除，与 Electron `handleCronAdd` 一致
                (
                    "deleteAfterRun",
                    json!(schedule.get("kind").and_then(|v| v.as_str()) == Some("at")),
                ),
                ("maxIterations", json!(0)),
                ("enabled", json!(true)),
            ];
            for (key, value) in defaults {
                if !params.contains_key(key) {
                    params.insert(key.to_string(), value);
                }
            }
            let _ = now;

            let result = call_worker_public(worker, M_CREATE, json_to_mp(&JsonValue::Object(params)))
                .await
                .map(|v| mp_to_json(&v));
            Some(match result {
                Ok(value) => {
                    if value.get("success").and_then(|v| v.as_bool()) == Some(false)
                        || value.get("error").is_some()
                    {
                        Ok(value)
                    } else {
                        Ok(json!({ "success": true, "jobId": job_id, "name": name, "schedule": schedule }))
                    }
                }
                Err(e) => Ok(json!({ "error": e })),
            })
        }

        "cron:update" => {
            let job_id = map_str(args, "jobId").or_else(|| map_str(args, "id"));
            let patch = map_get(args, "patch").map(mp_to_json);
            let (Some(job_id), Some(patch)) = (job_id, patch) else {
                return Some(Ok(json!({ "error": "jobId and patch are required" })));
            };
            if !patch.is_object() || patch.as_object().map(|m| m.is_empty()).unwrap_or(true) {
                return Some(Ok(json!({ "error": "patch is required" })));
            }

            // 先确认任务存在，再改。Electron 的 `handleCronUpdate` 就是这么做的：
            // 缺这一步时 worker 的 update 对不存在的 id 会静默"成功"，
            // 界面会显示改成功了但列表里什么都没有。
            match get_job(worker, &job_id).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return Some(Ok(json!({ "error": format!("Job \"{job_id}\" not found") })))
                }
                Err(e) => return Some(Ok(json!({ "error": e }))),
            }

            let db_patch = patch_to_db(&patch);
            let params = json!({
                "id": job_id,
                "patch": db_patch,
                "updateTimestamp": true
            });
            let result = call_worker_public(worker, M_UPDATE, json_to_mp(&params))
                .await
                .map(|v| mp_to_json(&v));
            Some(match result {
                Ok(value) => {
                    if value.get("success").and_then(|v| v.as_bool()) == Some(false)
                        || value.get("error").is_some()
                    {
                        Ok(value)
                    } else {
                        Ok(json!({ "success": true, "jobId": job_id }))
                    }
                }
                Err(e) => Ok(json!({ "error": e })),
            })
        }

        other => {
            let hint = UNIMPLEMENTED
                .iter()
                .find(|(name, _)| *name == other)
                .map(|(_, why)| *why);
            hint.map(|why| Ok(json!({ "error": why })))
        }
    }
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 生成任务 id。格式与 Electron `generateId()` 同族（时间戳前缀 + 随机段），
/// 只要求唯一，不参与解析。
fn generate_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:x}{:x}", nanos, std::process::id())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_json_string_becomes_object() {
        let row = json!({
            "id": "j1",
            "name": "n",
            "schedule_json": "{\"kind\":\"every\",\"every\":60000}"
        });
        let job = row_to_job(&row);
        assert!(job["schedule"].is_object(), "schedule 必须是对象，否则 asCronJob 会丢掉整行");
        assert_eq!(job["schedule"]["kind"], "every");
        assert_eq!(job["schedule"]["every"], 60000);
    }

    #[test]
    fn schedule_json_object_is_kept() {
        let row = json!({ "id": "j2", "schedule_json": { "kind": "at", "at": 123 } });
        let job = row_to_job(&row);
        assert_eq!(job["schedule"]["kind"], "at");
    }

    #[test]
    fn broken_schedule_json_yields_empty_object_not_drop() {
        // 解析失败时给 `{}`：渲染层的 `!record.schedule` 对 `{}` 为假，
        // 所以任务**还留在列表里**，只是调度规则显示不出来。
        let row = json!({ "id": "j3", "schedule_json": "not-json" });
        let job = row_to_job(&row);
        assert!(job["schedule"].is_object());
        assert_eq!(job["schedule"].as_object().unwrap().len(), 0);
    }

    #[test]
    fn non_object_row_passes_through() {
        let job = row_to_job(&json!("weird"));
        assert_eq!(job, json!("weird"));
    }

    #[test]
    fn patch_translates_schedule_to_schedule_json() {
        let patch = json!({ "name": "x", "schedule": { "kind": "cron", "expr": "* * * * *" } });
        let db = patch_to_db(&patch);
        assert!(db.get("schedule").is_none(), "`schedule` 必须被移除");
        assert_eq!(db["scheduleJson"]["expr"], "* * * * *");
        assert_eq!(db["name"], "x");
    }

    #[test]
    fn generate_id_is_unique_enough() {
        let a = generate_id();
        let b = generate_id();
        assert_ne!(a, b);
    }
}
