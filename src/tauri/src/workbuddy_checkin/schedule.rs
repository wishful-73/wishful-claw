//! 签到的时间窗：北京 08:00 + 按日期算出的抖动。
//!
//! 这里全是**纯函数**：不读时钟（调用方给毫秒）、不发请求，单测直接喂边界值。
//! 拆出独立文件的原因：`workbuddy_checkin.rs` 撞了 500 行门禁（`AGENTS.md` §大文件拆分）。

use chrono::{DateTime, Timelike, Utc};

/// 北京时间的起始分钟数（08:00）。
pub(super) const CHECKIN_START_MINUTE: u32 = 8 * 60;
/// 08:00 之后再错开的上限（分钟）。
pub(super) const MAX_DELAY_MINUTES: u32 = 10;
const CN_OFFSET_MS: i64 = 8 * 60 * 60 * 1000;

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 北京时间的日期与当日分钟数。不读时钟 —— 调用方给毫秒。
pub(super) fn beijing_clock(now_ms: i64) -> Option<(String, u32)> {
    let shifted = DateTime::<Utc>::from_timestamp_millis(now_ms + CN_OFFSET_MS)?;
    let date = shifted.format("%Y-%m-%d").to_string();
    Some((date, shifted.hour() * 60 + shifted.minute()))
}

/// 当天的错开分钟数（1~10）。用日期做种子：同一天算出来是同一个值。
pub(super) fn delay_minutes_for(date: &str) -> u32 {
    let mut hash: u64 = 0;
    for byte in date.bytes() {
        hash = (hash * 31 + u64::from(byte)) % 100_000;
    }
    1 + (hash % u64::from(MAX_DELAY_MINUTES)) as u32
}

/// 这一分钟该不该发请求。
pub(super) fn should_fire(now_ms: i64) -> bool {
    match beijing_clock(now_ms) {
        Some((date, minutes)) => minutes >= CHECKIN_START_MINUTE + delay_minutes_for(&date),
        None => false,
    }
}
