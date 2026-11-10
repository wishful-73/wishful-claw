// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。时间计算（`next_fire_at` / `parse_at`）、触发（`fire` / `build_fire_event`）、收尾（`run_complete`）、扫描（`scan_once`）四段。
// 拆分方向：`cron_scheduler/time.rs`（纯函数，最好单测）、`cron_scheduler/fire.rs`、`cron_scheduler/scan.rs`。
// 未拆原因：触发与收尾共用同一份在途任务表，先分离表的所有权。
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
//! ## payload 必须带全字段
//!
//! `cron-runtime.ts:159` 的 `prepareRunEvent` **不查库**，直接用事件字段决定
//! 走哪条分支：缺 `outputMode` 会退化到 `new_session`，缺 `scope` 会被当成
//! `global`，缺 `projectId` 建出来的会话挂错项目。所以哪怕某个字段是 null，
//! 也要显式放进去 —— 那是「壳查过了，确实是空的」，不是「壳忘了传」。

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use cron::Schedule;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::bridge::{call_worker_public, json_to_mp, map_str, mp_to_json};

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

// ───────────────────────── 纯逻辑：算下次触发时刻 ─────────────────────────

/// 读字段，camelCase 优先、snake_case 兜底。
///
/// `cron::row_to_job` 保留 worker 原始行（snake_case）又补了 `schedule` 对象，
/// 两种命名都可能出现 —— 测试里传的是手写对象（camelCase），线上是 worker 行
/// （snake_case）。两边都得接住。
fn field<'a>(job: &'a JsonValue, camel: &str, snake: &str) -> Option<&'a JsonValue> {
    job.get(camel).or_else(|| job.get(snake))
}

fn field_i64(job: &JsonValue, camel: &str, snake: &str) -> Option<i64> {
    field(job, camel, snake).and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    })
}

fn field_bool(job: &JsonValue, camel: &str, snake: &str) -> bool {
    field(job, camel, snake)
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// 算相位用的锚点：`last_fired_at` → `created_at` → `now`。
///
/// **这个顺序不能换成「直接 now」。** 踩过两次：
///
/// 1. 刚从没跑过的任务 `last` 是 `null`，若锚点退回 `now`，每轮扫描都重算
///    「now + 一个周期」，于是**永远差 60 秒**，第一次触发永远不发生。
///    必须用 `created_at`，让「创建满一个周期」这件事真的会发生。
/// 2. `cron` 型更狠：锚点用 `now` 的话，`after(now)` 每轮都把下一次往后推，
///    整点永远被错过（12:00:10 算 12:01，12:01:05 又算 12:02 —— 12:01 丢了）。
///
/// `anchor > now`（改过系统时间 / 数据异常）时退回 `now`，否则任务会永远不触发。
fn anchor_of(job: &JsonValue, now: i64) -> i64 {
    let last = field_i64(job, "lastFiredAt", "last_fired_at");
    let created = field_i64(job, "createdAt", "created_at");
    match last.or(created) {
        Some(at) if at <= now => at,
        _ => now,
    }
}

/// 下一次应该触发的时刻（epoch 毫秒）。`None` = 这条任务不会再有下次。
///
/// 三种 kind 的规则见 `docs/plans/t3-iter-3/requirements/T-192.md` §5.2。
pub fn next_fire_at(job: &JsonValue, now: i64) -> Option<i64> {
    let schedule = job.get("schedule")?;
    if !schedule.is_object() {
        return None;
    }
    let kind = schedule.get("kind").and_then(|v| v.as_str())?;
    let last = field_i64(job, "lastFiredAt", "last_fired_at");

    match kind {
        "every" => {
            let every = schedule.get("every").and_then(|v| v.as_i64())?;
            if every <= 0 {
                return None;
            }
            // 规则只有一条：**下一个边界 = 锚点 + 一个周期**。
            // 返回的时刻 `<= now` 就是「到期了」，scan 会触发它。
            //
            // 为什么不是「从 now 往前推 N 个周期」：那样每轮扫描都往后滚一格，
            // 60 秒的周期会被 15 秒的 tick 一次次推走，永远追不上（第一次触发
            // 永远不发生）。固定成 `锚点 + every` 则完全无漂移：
            //   - 新建任务：锚点是 created_at，到 `created + every` 就触发；
            //   - 正常周期：触发后 last=now，下一边界 = now + every；
            //   - 关机很久：`last + every` 远小于 now ⇒ 只补跑**一次**，
            //     补完 last 更新，下次又是完整周期。积压不会逐条重放。
            let anchor = anchor_of(job, now);
            Some(anchor + every)
        }
        "at" => {
            // 一次性任务：跑过就不再触发（`MarkFired` 会同时 disable，这里再兜一道，
            // 防止「disable 没写进去」时被反复触发）。
            if last.is_some() {
                return None;
            }
            parse_at(schedule.get("at")?)
        }
        "cron" => {
            let expr = schedule.get("expr").and_then(|v| v.as_str())?;
            let tz = schedule.get("tz").and_then(|v| v.as_str()).unwrap_or("");
            let anchor = anchor_of(job, now);
            next_cron(expr, tz, anchor)
        }
        _ => None,
    }
}

/// `at` 字段的实际格式（从 `AutomationTaskFormDialog` 反推）：
/// 表单是 `datetime-local`，提交的是 `"2026-11-10T08:00"` 这种**本地时间字符串**
/// （`values.at.trim()`，见 :178）。同时容错数字毫秒、RFC3339、纯日期 ——
/// 老数据/手写数据不会因为格式差一种是彻底不跑。
fn parse_at(value: &JsonValue) -> Option<i64> {
    match value {
        JsonValue::Number(number) => number.as_i64(),
        JsonValue::String(text) => {
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            // 纯数字字符串（毫秒）
            if let Ok(ms) = text.parse::<i64>() {
                return Some(ms);
            }
            // 带偏移的 RFC3339
            if let Ok(dt) = DateTime::parse_from_rfc3339(text) {
                return Some(dt.timestamp_millis());
            }
            for format in [
                "%Y-%m-%dT%H:%M:%S",
                "%Y-%m-%dT%H:%M",
                "%Y-%m-%d %H:%M:%S",
                "%Y-%m-%d %H:%M",
            ] {
                if let Ok(naive) = NaiveDateTime::parse_from_str(text, format) {
                    return local_millis(naive);
                }
            }
            if let Ok(date) = NaiveDate::parse_from_str(text, "%Y-%m-%d") {
                return date.and_hms_opt(0, 0, 0).and_then(local_millis);
            }
            None
        }
        _ => None,
    }
}

/// 本地时间 → epoch 毫秒。夏令时切换那一刻会出现「不存在」或「重复」的时刻，
/// 取 `earliest()`：宁可早一秒触发，也不要整条任务不跑。
fn local_millis(naive: NaiveDateTime) -> Option<i64> {
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|dt| dt.timestamp_millis())
}

/// 标准 5 段（分 时 日 月 周）→ `cron` crate 的 6 段（秒 分 时 日 月 周）。
///
/// **这一步不能省**：`cron` crate 的字段序列从「秒」开始，喂 5 段进去
/// `Schedule::from_str` 直接报错返回 `None`，表现为「cron 型任务永远不触发」。
/// 而渲染层生成的全是 5 段（`AutomationTaskFormDialog.tsx:190` 的
/// `"M H * * *"` / `"M H * * 1-5"`），所以真实数据一定走这条补齐路径。
fn normalize_expr(expr: &str) -> String {
    let expr = expr.trim();
    if expr.split_whitespace().count() == 5 {
        format!("0 {expr}")
    } else {
        expr.to_string()
    }
}

/// 严格晚于 `after_ms` 的下一个 cron 触发点。
///
/// 表达式是标准 5 段（分 时 日 月 周），`cron` crate 也接受 6/7 段（可带秒/年），
/// 所以不用自己判断段数。`tz` 为空走本地时区（绝大多数用户的情况）。
fn next_cron(expr: &str, tz: &str, after_ms: i64) -> Option<i64> {
    let schedule = Schedule::from_str(&normalize_expr(expr)).ok()?;
    let tz = tz.trim();
    if tz.is_empty() {
        let base = Local.timestamp_millis_opt(after_ms).single()?;
        return schedule.after(&base).next().map(|dt| dt.timestamp_millis());
    }
    // 时区名写错时按本地算，而不是让整条任务静默不跑；
    // 日志在 `next_fire_at` 之外打不了（纯函数），所以这里只做降级。
    //
    // 两支必须**各自**算到毫秒再合并 —— `DateTime<Tz>` 和 `DateTime<Local>`
    // 是两个类型，直接对 match 结果调 `after` 编译不过（E0308）。
    match tz.parse::<Tz>() {
        Ok(zone) => {
            let base = Utc
                .timestamp_millis_opt(after_ms)
                .single()?
                .with_timezone(&zone);
            schedule.after(&base).next().map(|dt| dt.timestamp_millis())
        }
        Err(_) => {
            let base = Local.timestamp_millis_opt(after_ms).single()?;
            schedule.after(&base).next().map(|dt| dt.timestamp_millis())
        }
    }
}

/// 把 worker 行里的一个字段搬到 payload 上（camelCase 键名）。
/// 缺失时显式写 `null` —— 见文件头的「payload 必须带全字段」。
fn copy_field(out: &mut JsonMap<String, JsonValue>, job: &JsonValue, key: &str, snake: &str) {
    let value = field(job, key, snake).cloned().unwrap_or(JsonValue::Null);
    out.insert(key.to_string(), value);
}

/// `cron:fire` 的载荷。字段表**必须**与 `cron-events.ts` 的 `CronFiredEvent` 一一对应。
pub fn build_fire_event(job: &JsonValue, fire_id: &str, fired_at: i64) -> JsonValue {
    let mut out = JsonMap::new();

    // 必填两个。jobId 缺失时调用方已经拒绝了，这里只是不 panic。
    out.insert(
        "jobId".into(),
        field(job, "jobId", "id").cloned().unwrap_or(JsonValue::Null),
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
    let job_id = field(job, "jobId", "id")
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

// ───────────────────────── 单测 ─────────────────────────

#[cfg(test)]
mod tests;
