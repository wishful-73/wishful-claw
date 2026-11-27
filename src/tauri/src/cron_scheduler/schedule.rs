//! 纯逻辑：读字段、算相位、算下一次触发时刻。全是纯函数，最好单测。

use std::str::FromStr;

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use cron::Schedule;
use serde_json::Value as JsonValue;

/// 读字段，camelCase 优先、snake_case 兜底。
///
/// `cron::row_to_job` 保留 worker 原始行（snake_case）又补了 `schedule` 对象，
/// 两种命名都可能出现 —— 测试里传的是手写对象（camelCase），线上是 worker 行
/// （snake_case）。两边都得接住。
pub(super) fn field_of<'a>(
    job: &'a JsonValue,
    camel: &str,
    snake: &str,
) -> Option<&'a JsonValue> {
    job.get(camel).or_else(|| job.get(snake))
}

pub(super) fn field_i64(job: &JsonValue, camel: &str, snake: &str) -> Option<i64> {
    field_of(job, camel, snake).and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    })
}

pub(super) fn field_bool(job: &JsonValue, camel: &str, snake: &str) -> bool {
    field_of(job, camel, snake)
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
pub(super) fn parse_at(value: &JsonValue) -> Option<i64> {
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
pub(super) fn normalize_expr(expr: &str) -> String {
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
pub(super) fn next_cron(expr: &str, tz: &str, after_ms: i64) -> Option<i64> {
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
