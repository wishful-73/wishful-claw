//! 定时任务（`cron:*`，T-013）—— **数据库半边**。
//!
//! ## 范围交代（重要，别当成"已完整实现"）
//!
//! Electron 侧的 cron 是一整套调度引擎：`node-cron` + `setTimeout/setInterval` +
//! 内存 Map 状态 + 触发时往渲染层推 `cron:fire`。**调度器那一半在
//! `cron_scheduler.rs`（T-192）**，本模块只做「数据能读能改」。
//!
//! | channel | 处理方式 | 状态 |
//! |---|---|---|
//! | `cron:list` | `db/crons-list` + 行→对象还原 | ✅ |
//! | `cron:toggle` | `db/crons-toggle` | ✅ |
//! | `cron:delete` | `db/crons-delete` | ✅ |
//! | `cron:add` | `db/crons-create` | ✅ |
//! | `cron:update` | `db/crons-update` | ✅ |
//! | `cron:run-now` | 借 `cron_scheduler::run_now` | ✅ T-192 |
//! | `cron:run-complete` | 借 `cron_scheduler::run_complete` | ✅ T-192 |
//! | `cron:runs` / `cron:run-detail` / `cron:abort-run` | 渲染层零调用方（见下） | ❌ 明确报错 |
//!
//! **那七条为什么不做**：渲染层写运行记录走的是
//! `window.api.workerRequest('db/cron-runs-*')`，**绕过壳通道**直连 worker
//! （`cron-runtime.ts:298` / `:313`）。所以 `cron:run:create` / `cron:run:update` /
//! `cron:runs` / `cron:run-detail` / `cron:run-log:append` /
//! `cron:run-messages:replace` / `cron:abort-run` 在本仓**零调用点**。
//! 实现了也没有用户可见收益 —— 真正需要的是 `cron:fire` 有人发，那是 T-192。
//!
//! ## 一个必须做的转换：`schedule_json` → `schedule`
//!
//! worker 把 schedule 存成 JSON **字符串**（`schedule_json`），而渲染层
//! `cron-job-view.ts:58` 的判断是 `if (typeof record.id !== 'string' || !record.schedule) return null`
//! —— `schedule` 必须是**对象**。直接转发 `db/crons-list` 的原始行，
//! 每一行都会被 `asCronJob` 丢成 `null`，自动化页看起来就是「一条任务都没有」。
//!
//! 这就是「转发就行」和「真的能用」的差别。同样的转换调度器也要用
//! （它得读 `schedule.kind`），所以 `row_to_job` 是 `pub(crate)` 的。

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
///
/// `cron:run-now` / `cron:run-complete` 已由 T-192 接上（见 `cron_scheduler.rs`），
/// 从这张表里移除了 —— 留着会让人以为还是没做。
const UNIMPLEMENTED: &[(&str, &str)] = &[
    ("cron:runs", "运行历史读取尚未实现"),
    ("cron:run-detail", "运行详情读取尚未实现"),
    ("cron:abort-run", "中止运行需要调度器，Tauri 壳尚未实现"),
    ("cron:run:create", "运行记录创建尚未实现"),
    ("cron:run:update", "运行记录更新尚未实现"),
    ("cron:run-log:append", "运行日志追加尚未实现"),
    ("cron:run-messages:replace", "运行消息替换尚未实现"),
];

/// 解 `schedule_json`：最多剥两层字符串，最终必须是对象。
///
/// ## 为什么最多要剥两层
///
/// worker 的 `schedule_json` 在库里是**文本**，`CronRow.ScheduleJson` 是 C# `string`，
/// 序列化给壳时自然多一层引号 —— 所以第一次 `from_str` 得到的才是真正的对象。
///
/// 但历史数据里可能被**双重编码**：写入侧的 `DbCronTools.RequireRawJson` 用的是
/// `GetRawText()`，吃对象得到 `{"kind":...}`（正确），吃**字符串**得到
/// `"{\"kind\":...}"`（多一层）。本仓 `cron:add` 曾经把 schedule 自己
/// `to_string` 之后再交给 worker，于是库里存的就是后者 —— 表现为
/// `cron:list` 的 `schedule` 是个字符串、`schedule.kind` 永远 undefined、
/// 自动化页显示不出规则，而且是**静默**的。
///
/// 所以这里见到字符串就再解一层。写入口已经改成传对象了，这层兜底只为老数据。
fn decode_schedule(raw: &JsonValue) -> Option<JsonValue> {
    let mut current = match raw {
        JsonValue::String(text) => serde_json::from_str::<JsonValue>(text).ok()?,
        other if other.is_object() => other.clone(),
        _ => return None,
    };

    // 再剥最多两层。还有字符串套字符串说明数据坏了，返回 None 让它落成 `{}`。
    for _ in 0..2 {
        let JsonValue::String(text) = &current else {
            break;
        };
        match serde_json::from_str::<JsonValue>(text) {
            Ok(next) => current = next,
            Err(_) => return None,
        }
    }

    current.is_object().then_some(current)
}

/// worker 行（snake_case）→ 渲染层对象（camelCase + `schedule` 对象）。
///
/// 只做**必要**的字段映射，不做完整 40 字段还原：
/// 渲染层 `asCronJob` 的每一个取值点都写了 `record.xxx ?? record.xxx_yyy` 的兜底，
/// 而 worker 返回的就是 snake_case，所以**原样带过去它也能读**。
/// 唯一不能原样带的是 `schedule_json` —— 它是字符串，`asCronJob` 要求对象。
///
/// `pub(crate)`：`cron_scheduler` 也要用（它得读 `schedule.kind` 算下次触发）。
pub(crate) fn row_to_job(row: &JsonValue) -> JsonValue {
    let JsonValue::Object(map) = row else {
        return row.clone();
    };

    let mut out: JsonMap<String, JsonValue> = map.clone();

    if let Some(raw) = map.get("schedule_json").or_else(|| map.get("scheduleJson")) {
        match decode_schedule(raw) {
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

pub(crate) async fn get_job(
    worker: &crate::worker::Worker,
    id: &str,
) -> Result<Option<JsonValue>, String> {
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
    app: &tauri::AppHandle,
    worker: &crate::worker::Worker,
    scheduler: &crate::cron_scheduler::Scheduler,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "cron:list" => Some(list(worker, args).await),

        // T-192：触发一次。与定时扫描共用 `cron_scheduler::fire`，
        // 不另写一套 —— 两条路分家的话，默认值迟早分叉。
        "cron:run-now" => Some(Ok(crate::cron_scheduler::run_now(app, worker, scheduler, args).await)),

        // T-192：渲染层跑完的回执。带 `deleteAfterRun` 的任务在这里归档。
        "cron:run-complete" => Some(Ok(
            crate::cron_scheduler::run_complete(worker, scheduler, args).await,
        )),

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

            // `scheduleJson` 必须传**对象**，不能传字符串。
            //
            // worker 侧 `DbCronTools.RequireRawJson` 用的是 `value.GetRawText()`：
            // 吃对象得到 `{"kind":"every","every":60000}`（正确）；
            // 吃字符串得到 `"{\"kind\":...}"`（**多一层引号**，落库即成双重编码）。
            // C# 那边字段类型叫 `string ScheduleJson` 只是「库里的列是文本」，
            // 不代表 IPC 参数要自己 stringify —— 这一条踩过，见 `decode_schedule`。
            let job_id = generate_id();
            let now = now_millis();
            let mut params = JsonMap::new();
            params.insert("id".into(), json!(job_id));
            params.insert("name".into(), json!(name));
            params.insert("prompt".into(), json!(prompt));
            params.insert("scheduleJson".into(), schedule.clone());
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

pub(crate) fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 生成任务 id。格式与 Electron `generateId()` 同族（时间戳前缀 + 随机段），
/// 只要求唯一，不参与解析。调度器的 `fireId` 也用它。
pub(crate) fn generate_id() -> String {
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
    fn double_encoded_schedule_json_is_decoded() {
        // 历史数据 / 旧 `cron:add` 的子产物：库里存的文本自己还带一层引号。
        // 只剥一层的实现会在这里拿到**字符串**，`schedule.kind` 变 undefined，
        // 调度器算不出下次触发时刻 —— 自动化任务静默失效。
        let inner = json!({ "kind": "cron", "expr": "0 8 * * *" });
        let once = serde_json::to_string(&inner).unwrap();
        let twice = serde_json::to_string(&once).unwrap();
        let row = json!({ "id": "j4", "schedule_json": twice });

        let job = row_to_job(&row);
        assert!(job["schedule"].is_object(), "双重编码也要还原成对象");
        assert_eq!(job["schedule"]["kind"], "cron");
        assert_eq!(job["schedule"]["expr"], "0 8 * * *");
    }

    #[test]
    fn schedule_that_decodes_to_a_scalar_yields_empty_object() {
        // `"123"` 剥一层是数字，不是调度规则 —— 给 `{}`，别让调度器去猜。
        let row = json!({ "id": "j5", "schedule_json": "\"123\"" });
        let job = row_to_job(&row);
        assert!(job["schedule"].is_object());
        assert_eq!(job["schedule"].as_object().unwrap().len(), 0);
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
