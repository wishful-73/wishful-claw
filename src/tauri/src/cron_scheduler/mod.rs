//! 定时任务调度器（T-192）：到点 emit `cron:fire`。
//!
//! ## 为什么需要这个文件
//!
//! `cron.rs` 只做了「数据能读能改」那半边，模块头注释里写得很清楚：
//! Electron 侧的 cron 是 `node-cron` + 内存 Map + 触发时推 `cron:fire`，
//! **那部分没拷过来**。后果不是报错，而是**静默失效**：任务显示「已启用」，
//! 到点什么都不发生，日志里一行错误都没有。用户只会怀疑自己写错了表达式。
//!
//! 本模块只做一件事，别的都不做：**到点把 `cron:fire` 推给渲染层，并把
//! `last_fired_at` 记上。** 建会话、跑 agent、落 run 行、投递结果全在
//! `renderer/src/lib/tools/cron-runtime.ts`，那边已经是完整的（639 行），
//! `App.tsx:201` 早就 `initializeCronRuntime()` 挂上了监听。
//!
//! 所以壳这边**唯一**缺的就是「谁来 emit」。
//!
//! ## 三条铁律
//!
//! 1. **不补跑**。应用关 8 小时，`every=30min` 的任务积压 16 次 —— 全部补跑会在
//!    启动瞬间炸出 16 个 agent 会话，把配额和内存一块打爆。规则是保持相位、
//!    丢弃积压（`next = last + k*every`，`k` 取到 `> now` 的最小值）。
//! 2. **不把调度器放渲染层**。Chromium 会节流后台定时器（最小化后 `setTimeout`
//!    从 1s 变 1min 甚至更久），放渲染层等于「窗口一收起来就不准时」。
//! 3. **`run-now` 和定时触发走同一条路**（`fire`）。分成两份实现的话，
//!    两条路的默认值迟早分叉，表现为「手动执行没事，到点执行就错」。
//!
//! ## 分片
//!
//! | 文件 | 职责 |
//! |---|---|
//! | [`schedule`] | 读字段、算相位锚点、`every`/`at`/`cron` 三种规则的纯时间计算 |
//! | [`payload`] | `cron:fire` 载荷构造（字段表与渲染层一一对应） |
//! | `mod` | 在途 fire 表、触发、收尾、扫描循环、安装 |

mod payload;
mod schedule;

pub use payload::build_fire_event;
pub use schedule::next_fire_at;

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, json_to_mp, map_str, mp_to_json};
use schedule::{field_bool, field_of};

// 单测要直接摸这三种规则的纯函数，这里给 `tests.rs` 的 `use super::*` 递进去。
#[cfg(test)]
use schedule::{next_cron, normalize_expr, parse_at};

/// 每 15 秒扫一次。最小粒度是分钟（`every` 的下限 60000），
/// 15s 留足抖动余量，又不会让「整分钟」的任务晚太多。
const TICK: Duration = Duration::from_secs(15);

/// 拉取待触发的任务。`enabledOnly` 让 worker 直接过滤掉停用的。
const M_LIST: &str = "db/crons-list";
const M_MARK_FIRED: &str = "db/crons-mark-fired";
const M_DELETE: &str = "db/crons-delete";

const EVT_FIRE: &str = "cron:fire";

/// 已发出、还没收到回执的 fire。`fireId -> 记录`。
///
/// 用途只有一个：`cron:run-complete` 时确认「这个 fireId 真是我们自己发的」，
/// 防止渲染层拿着旧 id 误删任务。超过 `ACTIVE_FIRE_TTL_MS` 的条目在每轮扫描里
/// 清掉 —— 渲染层崩溃/重载后不会回调，不清就是稳定泄漏。
pub struct Scheduler {
    active: Mutex<HashMap<String, ActiveFire>>,
}

struct ActiveFire {
    job_id: String,
    started_at: i64,
}

/// 2 小时。一次 cron 跑很久是正常的（`waitForCronSessionCompletion` 等 30 分钟），
/// 但超过 2 小时还没回执的，只可能是渲染层已经没了。
const ACTIVE_FIRE_TTL_MS: i64 = 2 * 60 * 60 * 1000;

impl Scheduler {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
        }
    }

    fn remember(&self, fire_id: &str, job_id: &str, now: i64) {
        if let Ok(mut map) = self.active.lock() {
            map.insert(
                fire_id.to_string(),
                ActiveFire {
                    job_id: job_id.to_string(),
                    started_at: now,
                },
            );
        }
    }

    /// 取出并移除。返回 `None` 说明这个 `fireId` 不是我们发的（或已过期清理）。
    fn take(&self, fire_id: &str) -> Option<String> {
        self.active
            .lock()
            .ok()
            .and_then(|mut map| map.remove(fire_id))
            .map(|fire| fire.job_id)
    }

    fn prune(&self, now: i64) {
        if let Ok(mut map) = self.active.lock() {
            map.retain(|_, fire| now - fire.started_at < ACTIVE_FIRE_TTL_MS);
        }
    }
}

impl Default for Scheduler {
    fn default() -> Self {
        Self::new()
    }
}

// ───────────────────────── 副作用：真的触发一次 ─────────────────────────

/// 触发一次。**定时扫描和 `cron:run-now` 共用这一条路。**
///
/// 顺序说明：先 `mark-fired` 再 emit。反过来的话，worker 写失败时任务会一直
/// 处在「到期但没标记」的状态，每 15 秒重推一次 `cron:fire`，渲染层就会
/// 反复建会话 —— 那比「丢一次触发」严重得多。先标记的代价最多是丢一次。
pub async fn fire(
    app: &tauri::AppHandle,
    worker: &crate::worker::Worker,
    scheduler: &Scheduler,
    job: &JsonValue,
    now: i64,
) -> Result<String, String> {
    let job_id = field_of(job, "jobId", "id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or("任务缺少 id")?
        .to_string();

    let kind = job
        .get("schedule")
        .and_then(|s| s.get("kind"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    // 一次性任务触发后自动停用。`MarkFired` 的 `disable` 参数就是为这个准备的，
    // 不传的话任务会「已触发但还显示启用」，界面看起来像没跑。
    let disable = kind == "at";

    let marked = call_worker_public(
        worker,
        M_MARK_FIRED,
        json_to_mp(&json!({ "id": job_id, "firedAt": now, "disable": disable })),
    )
    .await
    .map(|value| mp_to_json(&value))?;

    if marked.get("success").and_then(|v| v.as_bool()) == Some(false) {
        let error = marked
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("标记触发失败");
        return Err(format!("{error} (job {job_id})"));
    }

    let fire_id = crate::cron::generate_id();
    scheduler.remember(&fire_id, &job_id, now);

    let payload = build_fire_event(job, &fire_id, now);
    crate::events::emit_to_renderer(app, EVT_FIRE, payload);

    crate::log::log_from(
        "cron",
        &format!(
            "触发 job={job_id} name={} kind={kind} fireId={fire_id}",
            job.get("name").and_then(|v| v.as_str()).unwrap_or("-")
        ),
    );

    Ok(fire_id)
}

/// `cron:run-now`。渲染层 `AutomationPage.tsx:179` 只看 `result?.error`。
pub async fn run_now(
    app: &tauri::AppHandle,
    worker: &crate::worker::Worker,
    scheduler: &Scheduler,
    args: &rmpv::Value,
) -> JsonValue {
    let Some(job_id) = map_str(args, "jobId").or_else(|| map_str(args, "id")) else {
        return json!({ "error": "jobId is required" });
    };

    let job = match crate::cron::get_job(worker, &job_id).await {
        Ok(Some(job)) => job,
        Ok(None) => return json!({ "error": format!("Job \"{job_id}\" not found") }),
        Err(error) => return json!({ "error": error }),
    };

    // `run-now` 不因为「还没到期」而改变 last_fired_at 的语义 —— 它和正常触发
    // 完全同构，所以 `every` 型任务点「立即执行」之后会从这一刻重新计时。
    match fire(app, worker, scheduler, &job, crate::cron::now_millis()).await {
        Ok(fire_id) => json!({ "success": true, "fireId": fire_id, "jobId": job_id }),
        Err(error) => json!({ "error": error }),
    }
}

/// `cron:run-complete`。渲染层 `cron-runtime.ts:576` 在跑完后调用。
///
/// 拿到 `archived === true` 时它会 emit `job_removed`，把一次性任务从界面摘掉。
pub async fn run_complete(
    worker: &crate::worker::Worker,
    scheduler: &Scheduler,
    args: &rmpv::Value,
) -> JsonValue {
    let Some(job_id) = map_str(args, "jobId").or_else(|| map_str(args, "id")) else {
        return json!({ "error": "jobId is required" });
    };
    let fire_id = map_str(args, "fireId");

    // 能用 fireId 反查就以表为准：渲染层传的 jobId 可能已经被改过，
    // 而 fire 表里记的是「这一刻真正触发的是哪条任务」。
    let job_id = match fire_id.as_deref().and_then(|id| scheduler.take(id)) {
        Some(from_fire) => from_fire,
        None => job_id,
    };

    let deleted_after_run = match crate::cron::get_job(worker, &job_id).await {
        Ok(Some(job)) => field_bool(&job, "deleteAfterRun", "delete_after_run"),
        // 任务已经不在了（已删）：对渲染层来说就是「收尾成功，列表里没有它」。
        Ok(None) => return json!({ "success": true, "archived": true }),
        Err(error) => return json!({ "error": error }),
    };

    if !deleted_after_run {
        return json!({ "success": true });
    }

    match call_worker_public(
        worker,
        M_DELETE,
        json_to_mp(&json!({ "id": job_id })),
    )
    .await
    .map(|value| mp_to_json(&value))
    {
        Ok(value) if value.get("success").and_then(|v| v.as_bool()) == Some(false) => {
            let error = value
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("删除任务失败");
            json!({ "error": error })
        }
        Ok(_) => json!({ "success": true, "archived": true }),
        Err(error) => json!({ "error": error }),
    }
}

// ───────────────────────── 循环 ─────────────────────────

/// 一轮扫描。抽出来是为了能在测试/诊断里单独调，不必等 15 秒。
pub async fn scan_once(
    app: &tauri::AppHandle,
    worker: &crate::worker::Worker,
    scheduler: &Scheduler,
    now: i64,
) -> Result<usize, String> {
    scheduler.prune(now);

    let rows = call_worker_public(
        worker,
        M_LIST,
        json_to_mp(&json!({ "enabledOnly": true, "includeDeleted": false })),
    )
    .await
    .map(|value| mp_to_json(&value))?;

    let Some(items) = rows.as_array() else {
        // worker 回的不是数组（理论上不该发生）。当空表处理：
        // 调度器安静一轮，比整轮 panic 好的多。
        return Ok(0);
    };

    let mut fired = 0usize;
    for raw in items {
        let job = crate::cron::row_to_job(raw);
        let Some(next) = next_fire_at(&job, now) else {
            continue;
        };
        if next > now {
            continue;
        }
        match fire(app, worker, scheduler, &job, now).await {
            Ok(_) => fired += 1,
            Err(error) => crate::log::log_from(
                "cron",
                &format!(
                    "触发失败 job={}: {error}",
                    job.get("id").and_then(|v| v.as_str()).unwrap_or("-")
                ),
            ),
        }
    }
    Ok(fired)
}

pub fn install(
    app: tauri::AppHandle,
    worker: std::sync::Arc<crate::worker::Worker>,
    scheduler: std::sync::Arc<Scheduler>,
) {
    crate::log::log_from(
        "cron",
        &format!("调度器已安装: tick={}ms", TICK.as_millis()),
    );

    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(TICK);
        loop {
            ticker.tick().await;
            if let Err(error) = scan_once(&app, &worker, &scheduler, crate::cron::now_millis()).await
            {
                // worker 没起来时这行每 15 秒一次。不静默，但也不 panic。
                crate::log::log_from("cron", &format!("扫描失败: {error}"));
            }
        }
    });
}

#[cfg(test)]
mod tests;
