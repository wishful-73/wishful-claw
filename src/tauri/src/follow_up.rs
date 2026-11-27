//! 会话跟进（`session-follow-up:*`，T-088）——壳侧的调度与持久化恢复。
//!
//! ## 为什么必须有这个模块
//!
//! 渲染层 `session-follow-up-runtime.ts` 用了七条通道（create / reschedule /
//! complete / fail / cancel / mark-notified / renderer-ready），壳侧**一条都没有**。
//! 它们不在 `THIN_FORWARDERS` 里，于是全部落进 `guess_worker_method` 兜底：
//! `session-follow-up:create` 被猜成 `session-follow-up/create` 发给 worker，
//! 而 worker 注册的是 `db/session-follow-ups-create` —— **名字差两层**，必失败。
//!
//! 后果不是「少个提示」这么轻：`project-send-message.ts` 在派发到目标会话之前
//! 先建跟进，建不上就整条派发链路返回失败，**「发消息给另一个会话并等结果」这个
//! 能力直接不可用**，而且渲染层 `catch` 得很干净，界面上看不出是壳没实现。
//!
//! ## 与 Electron 旧实现的三处刻意差异
//!
//! 1. **不做内存里那张 `timers` 表，改成轮询数据库**。
//!    旧实现 `session-follow-up-scheduler.ts` 用 `setTimeout` 精确计时，再配一套
//!    `restore()` + 5 分钟 `CLAIM_RECOVERY_MS` 兜底，本质是「内存是主、数据库是备份」，
//!    两套状态各有一套边界 bug（`restore` 有 `restored` 标志位，`force` 与并发调用
//!    互相干扰）。这里反过来：**`session_follow_ups` 表是唯一事实来源**，壳每
//!    〔POLL_INTERVAL〕秒问一次「哪些到期了」。
//!    代价是最多 10 秒延迟（提醒类功能，不是调度器精度要求）；换来的是：
//!    进程被强杀、断电、用户关机再开，**到期的行第一轮就被扫出来**，
//!    不需要任何「恢复状态」代码，也不存在「内存里记着但表里已改」的分叉。
//! 2. **`renderer-ready` 不再承担「恢复定时器」职责，只做一次立即扫描**。
//!    旧实现那次 `restore(true)` 是因为定时器在内存里、主进程启动时表还没读；
//!    这里每轮天然重读，`renderer-ready` 只是让启动首屏更快对上时间。
//! 3. **不自己维护 claim 租约**。worker 的 `db/session-follow-ups-list-schedulable`
//!    进门第一件事就是把「`triggered` 且 `claimed_at` 超过 5 分钟」的行改回
//!    `waiting`（`DbSessionFollowUpTools.cs:26-30`）。重复一遍只会造出第二个阈值，
//!    两边迟早不一致。
//!
//! ## 一条不能省的自查
//!
//! `list-schedulable` 的 SQL 是 `WHERE status = 'waiting' ORDER BY follow_up_at`
//! —— **没有按时间过滤**。也就是说 worker 把未来还没到的行也一起返回了。
//! 「现在该不该触发」这个判断只能壳自己做，见 [`due_rows`]：漏掉它，应用一启动
//! 就会把明天才该提醒的跟进全部立刻烧掉。

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, json_to_mp, map_str, mp_to_json};
use crate::log;

// ───────────────────────── worker 方法（均已在 DbModule.cs:109-117 核实） ─────────────────────────

const M_LIST_SCHEDULABLE: &str = "db/session-follow-ups-list-schedulable";
const M_CLAIM: &str = "db/session-follow-ups-claim";
const M_CREATE: &str = "db/session-follow-ups-create";
const M_RESCHEDULE: &str = "db/session-follow-ups-reschedule";
const M_COMPLETE: &str = "db/session-follow-ups-complete";
const M_FAIL: &str = "db/session-follow-ups-fail";
const M_CANCEL: &str = "db/session-follow-ups-cancel";
const M_MARK_NOTIFIED: &str = "db/session-follow-ups-mark-notified";

/// 往渲染层推的通道名。在 `events.rs` 的 `MESSAGEPACK_EVENTS` 里，
/// 所以 payload 必须是 `{__mpBin: base64}` —— 渲染端对它无条件走 MessagePack 解码。
const FIRE_EVENT: &str = "session-follow-up:fire";

/// 轮询周期。取 10 秒：到期提醒的业务精度远低于此，而一次 `SELECT ... WHERE
/// status='waiting'` 在一个本地 SQLite 上是微秒级，不值得再为省这点开销引入
/// 「谁在什么时候订了哪个定时器」的额外状态。
const POLL_INTERVAL: Duration = Duration::from_secs(10);

/// 渲染层不可用时的重试间隔，对齐旧实现 `RENDERER_RETRY_MS`。
const RENDERER_RETRY_MS: i64 = 30_000;

// ───────────────────────── 纯函数（单测覆盖判据） ─────────────────────────

/// 从一行里取时间戳，同时认 `follow_up_at` 与 `followUpAt`。
///
/// worker 的 `SessionFollowUpRow` 用 `[JsonPropertyName("follow_up_at")]` 钉死了
/// snake_case，但壳中间任何一层（`mp_to_json`、未来的字段改写）都可能把它换成
/// camelCase。**两种都得接住**，否则一个命名策略变动会让整个调度静默停摆。
fn row_follow_up_at(row: &JsonValue) -> Option<i64> {
    row.get("follow_up_at")
        .or_else(|| row.get("followUpAt"))
        .and_then(|v| v.as_i64())
}

fn row_str(row: &JsonValue, key: &str) -> Option<String> {
    row.get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// 挑出此刻真正该触发的行。
///
/// **这个函数是 T-088 的核心判据**：worker 的 `list-schedulable` 只按
/// `status='waiting'` 过滤，**不按时间**，未来还没到的行照样返回。
/// 少了这道闸，应用一启动就会把未来所有提醒一次性烧光——
/// 现象是「刚打开就弹一堆提示，之后再也不提醒」。
///
/// 没有 `id` 的行直接丢掉：claim 需要 id，留着它只会在下一轮继续被选中，
/// 变成每 10 秒一次的无效 RPC。
pub fn due_rows(rows: &[JsonValue], now: i64) -> Vec<&JsonValue> {
    rows.iter()
        .filter(|row| row_str(row, "id").is_some())
        .filter(|row| row_follow_up_at(row).is_some_and(|at| at <= now))
        .collect()
}

// ───────────────────────── claim token ─────────────────────────

/// 生成一次领取的独占令牌。
///
/// 旧实现用 `randomUUID()`。壳里没有 uuid 依赖，而这个值的用途只有一条：
/// 「reschedule / complete / fail 时证明调用方就是当初 claim 的那一方」
/// —— `WHERE ... AND claim_token = @claimToken`。**不需要密码学强度**，
/// 只要能保证「同一进程内连续两次不同、跨重启不撞」。
/// 时间纳秒 + 进程号 + 进程内自增计数器三者拼起来满足，且零新增依赖。
fn new_claim_token() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
    format!("{:x}-{:x}-{:x}", nanos, std::process::id(), seq)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ───────────────────────── 向外推事件 ─────────────────────────

/// 把 `session-follow-up:fire` 推给渲染层，返回是否送达。
///
/// 送达失败**不能让行卡在 `triggered`**：那状态只有 worker 的 5 分钟租约能救回来，
/// 相当于用户白等 5 分钟。这里显式改成 30 秒后重试，对齐旧实现
/// `rescheduleAfterDeliveryFailure` 的语义。
fn emit_fire(app: &tauri::AppHandle, row: &JsonValue, claim_token: &str) -> bool {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use tauri::Emitter;

    let payload_json = json!({ "followUp": row, "claimToken": claim_token });
    let mut bytes = Vec::new();
    if rmpv::encode::write_value(&mut bytes, &crate::bridge::json_to_mp(&payload_json)).is_err() {
        log::log_from("follow-up", "编码 fire 事件失败");
        return false;
    }
    let event = crate::events::to_renderer_event(FIRE_EVENT);
    let payload = json!({ "__mpBin": STANDARD.encode(&bytes) });
    match app.emit(&event, payload) {
        Ok(()) => true,
        Err(e) => {
            log::log_from("follow-up", &format!("发送 `{event}` 失败: {e}"));
            false
        }
    }
}

// ───────────────────────── 扫描一轮 ─────────────────────────

/// 一轮扫描的结果。抽成结构体是为了**能断言**，而不是只打一行日志。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ScanOutcome {
    /// worker 返回的 waiting 行数（含尚未到期的）
    pub listed: usize,
    /// 其中此刻真的到期、且带 id 的行数
    pub due: usize,
    /// claim 成功的行数
    pub claimed: usize,
    /// 成功推进渲染层的行数
    pub fired: usize,
    /// 渲染层不可达、已排重试的行数
    pub retried: usize,
}

/// 扫一轮：读可调度行 → 过滤到期 → claim → 推事件。
///
/// 并发安全：`renderer-ready` 的即时扫描和后台 tick 可能同时进来，
/// 但 claim 是一条 `UPDATE ... WHERE status='waiting'`，只有一个能改到，
/// 另一个拿到 `changed = 0` 直接跳过。所以不需要额外加锁。
pub async fn scan_once(
    app: &tauri::AppHandle,
    worker: &crate::worker::Worker,
    now: i64,
) -> ScanOutcome {
    let mut outcome = ScanOutcome::default();

    let listed = match call_worker_public(
        worker,
        M_LIST_SCHEDULABLE,
        json_to_mp(&json!({ "now": now })),
    )
    .await
    {
        Ok(value) => mp_to_json(&value),
        Err(e) => {
            log::log_from("follow-up", &format!("读取可调度跟进失败: {e}"));
            return outcome;
        }
    };
    let rows = listed.as_array().cloned().unwrap_or_default();
    outcome.listed = rows.len();
    if rows.is_empty() {
        return outcome;
    }

    // 必须 clone 出来持有：`due_rows` 借的是 `rows`，而下面 await 期间不能长期持有借用。
    let due: Vec<JsonValue> = due_rows(&rows, now).into_iter().cloned().collect();
    outcome.due = due.len();

    for row in due {
        let Some(id) = row_str(&row, "id") else { continue };
        let token = new_claim_token();

        let claimed = call_worker_public(
            worker,
            M_CLAIM,
            json_to_mp(&json!({ "id": id, "claimToken": token, "now": now })),
        )
        .await;
        let claim_value = match claimed {
            Ok(v) => mp_to_json(&v),
            Err(e) => {
                log::log_from("follow-up", &format!("claim {id} 失败: {e}"));
                continue;
            }
        };
        if claim_value.get("success").and_then(|v| v.as_bool()) != Some(true) {
            // 正常竞争（另一路已经领走）或已到期被改状态，都不是错误。
            continue;
        }
        outcome.claimed += 1;

        // claim 返回的行带 `attempt_count` 递增后的值，比列表里那份新，优先用它。
        let fired_row = claim_value
            .get("followUp")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| row.clone());

        if emit_fire(app, &fired_row, &token) {
            outcome.fired += 1;
            log::log_from("follow-up", &format!("已触发跟进 {id}"));
            continue;
        }

        // 渲染层还没起来（启动早期）或页面已关。排 30 秒后重试。
        let retry_at = now + RENDERER_RETRY_MS;
        let rescheduled = call_worker_public(
            worker,
            M_RESCHEDULE,
            json_to_mp(&json!({
                "id": id,
                "claimToken": token,
                "followUpAt": retry_at,
                "lastError": "Renderer unavailable",
            })),
        )
        .await;
        match rescheduled {
            Ok(v) if mp_to_json(&v).get("success").and_then(|x| x.as_bool()) == Some(true) => {
                outcome.retried += 1;
            }
            Ok(_) => log::log_from(
                "follow-up",
                &format!("{id} 推送失败后重排被拒（claim 已失效？），等 worker 租约回收"),
            ),
            Err(e) => log::log_from("follow-up", &format!("{id} 推送失败后重排出错: {e}")),
        }
    }

    outcome
}

// ───────────────────────── 七条通道 ─────────────────────────

/// 原样透传一条变更请求。
///
/// worker 的 `SessionFollowUpMutationResult` 外层是 camelCase
/// （`success` / `changed` / `followUp` / `error`），而 `followUp` 行内字段被
/// `[JsonPropertyName]` 钉成 snake_case —— 这正是渲染层
/// `SessionFollowUpMutationResult` 期望的形状，**不加任何改写**才是对的。
async fn forward(
    worker: &crate::worker::Worker,
    method: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let value = call_worker_public(worker, method, args.clone()).await?;
    Ok(mp_to_json(&value))
}

/// `session-follow-up:*` 的入口。
///
/// 前缀守卫放第一行：这个模块在 `bridge::dispatch` 的链条里，
/// 漏了守卫会把所有后续模块的 channel 都当成自己的（T-014 踩过一模一样的事）。
pub async fn handle(
    app: &tauri::AppHandle,
    worker: &crate::worker::Worker,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    if !channel.starts_with("session-follow-up:") {
        return None;
    }

    match channel {
        "session-follow-up:create" => {
            // 旧实现 `session-follow-up-scheduler.ts:134` 的 `notificationKey ?? id`。
            // worker 的 Create 里也兜了同一个默认值，这里跟着补是为了让两层等价 ——
            // 将来 worker 那条兜底被删掉时，壳不用跟着改。
            let mut params = args.clone();
            let missing = map_str(&params, "notificationKey")
                .map(|s| s.is_empty())
                .unwrap_or(true);
            if missing {
                if let (Some(id), MpValue::Map(entries)) = (map_str(&params, "id"), &mut params) {
                    entries.push((MpValue::from("notificationKey"), MpValue::from(id)));
                }
            }
            Some(forward(worker, M_CREATE, &params).await)
        }

        "session-follow-up:reschedule" => Some(forward(worker, M_RESCHEDULE, args).await),
        "session-follow-up:complete" => Some(forward(worker, M_COMPLETE, args).await),
        "session-follow-up:fail" => Some(forward(worker, M_FAIL, args).await),
        "session-follow-up:cancel" => Some(forward(worker, M_CANCEL, args).await),
        "session-follow-up:mark-notified" => Some(forward(worker, M_MARK_NOTIFIED, args).await),

        // 渲染层初始化时调一次。旧实现在这里 `restore(true)` 重建定时器；
        // 本模块没有内存定时器可建，这里立即扫一轮即可（等价效果，不多一份状态）。
        "session-follow-up:renderer-ready" => {
            let outcome = scan_once(app, worker, now_ms()).await;
            if outcome.due > 0 {
                log::log_from(
                    "follow-up",
                    &format!(
                        "渲染层就绪，立即扫描：到期 {} / 领取 {} / 送达 {} / 待重试 {}",
                        outcome.due, outcome.claimed, outcome.fired, outcome.retried
                    ),
                );
            }
            Some(Ok(json!({ "success": true })))
        }

        _ => Some(Err(format!("未实现的跟进通道: {channel}"))),
    }
}

// ───────────────────────── 后台调度 ─────────────────────────

/// 装后台调度循环。
///
/// 用 `tauri::async_runtime::spawn` 而不是裸线程：循环体要 `await` worker 的
/// 管道请求，裸线程里没有运行时就调不动。这里每轮只有一次查询 + 少量 RPC，
/// 不占线程池。
pub fn install(app: tauri::AppHandle, worker: std::sync::Arc<crate::worker::Worker>) {
    log::log_from(
        "follow-up",
        &format!("调度器已安装: pollMs={}", POLL_INTERVAL.as_millis()),
    );

    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(POLL_INTERVAL);
        loop {
            ticker.tick().await;
            let outcome = scan_once(&app, &worker, now_ms()).await;
            // 每 10 秒打一行会把日志淹掉，只在真有事发生时说话。
            if outcome.due > 0 {
                log::log_from(
                    "follow-up",
                    &format!(
                        "到期 {} / 领取 {} / 送达 {} / 待重试 {}",
                        outcome.due, outcome.claimed, outcome.fired, outcome.retried
                    ),
                );
            }
        }
    });
}

// ───────────────────────── 单测 ─────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, at: i64) -> JsonValue {
        json!({ "id": id, "follow_up_at": at, "status": "waiting" })
    }

    #[test]
    fn due_rows_skips_future_rows() {
        // 这条是 T-088 的核心：worker 的 list-schedulable **不按时间过滤**，
        // 未来行也在返回值里。少了这道闸，应用一启动就把明天的提醒全烧光。
        let rows = vec![row("past", 100), row("now", 200), row("future", 300)];
        let picked: Vec<_> = due_rows(&rows, 200)
            .into_iter()
            .map(|r| r.get("id").unwrap().as_str().unwrap().to_string())
            .collect();
        assert_eq!(picked, vec!["past", "now"], "只该取 follow_up_at <= now 的行");
    }

    #[test]
    fn due_rows_accepts_camel_case_field() {
        // worker 现在给 snake_case，但命名策略一旦变动整条调度会静默停摆 ——
        // 两种都要认。
        let rows = vec![json!({ "id": "c", "followUpAt": 50 })];
        assert_eq!(due_rows(&rows, 100).len(), 1);
    }

    #[test]
    fn due_rows_drops_rows_without_id() {
        // 没 id 的行 claim 不了，留着它只会在每轮被重新选中，白打一次 RPC。
        let rows = vec![json!({ "follow_up_at": 10 }), row("ok", 10)];
        let picked = due_rows(&rows, 100);
        assert_eq!(picked.len(), 1);
        assert_eq!(picked[0].get("id").unwrap().as_str(), Some("ok"));
    }

    #[test]
    fn due_rows_skips_row_without_timestamp() {
        // 时间缺失 = 不知道什么时候该响。宁可不动，也不要当成「已到期」立刻烧掉。
        let rows = vec![json!({ "id": "no-time" })];
        assert!(due_rows(&rows, i64::MAX).is_empty());
    }

    #[test]
    fn due_rows_empty_input_stays_empty() {
        assert!(due_rows(&[], 1).is_empty());
    }

    #[test]
    fn claim_tokens_are_unique_within_process() {
        let a = new_claim_token();
        let b = new_claim_token();
        assert_ne!(a, b, "同一进程内连续两次必须不同，否则 claim 会互相覆盖");
    }

    #[test]
    fn claim_token_carries_process_id() {
        // 跨进程重启后计数器归零，靠进程号 + 纳秒时间戳避免与上一轮撞车。
        let token = new_claim_token();
        let pid_hex = format!("{:x}", std::process::id());
        assert!(
            token.contains(&pid_hex),
            "token 应包含进程号段（{pid_hex}），实得 {token}"
        );
    }

    #[test]
    fn scan_outcome_defaults_to_zero() {
        let o = ScanOutcome::default();
        assert_eq!(o, ScanOutcome { listed: 0, due: 0, claimed: 0, fired: 0, retried: 0 });
    }
}
