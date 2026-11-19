//! 签到状态账：把「今天尝试过」与「今天签成功过」分成两个字段。
//!
//! T-408 之前只有 `lastAttemptDate`，而它是在**发请求前**写下的 —— 于是
//! 「开机那一瞬网络还没就绪」这种一过性故障会把一整天烧掉，日志还写着「今天不再尝试」。
//!
//! 拆出独立文件的原因：`workbuddy_checkin.rs` 撞了 500 行门禁（`AGENTS.md` §大文件拆分），
//! 而这一层是纯读/写/复位逻辑，与时钟、HTTP 都不相干，边界最干净。

use std::path::{Path, PathBuf};

use serde_json::{json, Value as JsonValue};

use super::text;

pub(super) const STATE_FILE_NAME: &str = "workbuddy-checkin.json";

/// 一天一次的账要分两层：**尝试过**（防 hammer）与**签成功过**（要不要再试）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct CheckinState {
    /// 签成功（或服务端说今天已签）才写。
    pub(super) last_success_date: Option<String>,
    /// 发请求前先写 —— 中途崩了也不会一分钟一打。
    pub(super) last_attempt_date: Option<String>,
    /// 当日已打次数，`roll_day_if_needed` 跨天清零。
    pub(super) attempts_today: u32,
    /// 退避闸门：`now < retry_after_ms` 就不发请求。0 = 没有待退避。
    pub(super) retry_after_ms: i64,
}

pub(super) fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE_NAME)
}

/// 容错读：坏文件当「今天还没签」，不能让整个调度器卡死。
pub(super) fn read_state(data_dir: &Path) -> CheckinState {
    let Ok(raw) = std::fs::read_to_string(state_path(data_dir)) else {
        return CheckinState::default();
    };
    let Ok(value) = serde_json::from_str::<JsonValue>(&raw) else {
        return CheckinState::default();
    };
    let date_of = |key: &str| {
        let date = text(value.get(key)).trim().to_string();
        (!date.is_empty()).then_some(date)
    };
    let mut state = CheckinState {
        last_success_date: date_of("lastSuccessDate"),
        last_attempt_date: date_of("lastAttemptDate"),
        attempts_today: value
            .get("attemptsToday")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32,
        retry_after_ms: value.get("retryAfterMs").and_then(|v| v.as_i64()).unwrap_or(0),
    };
    // 旧格式（没有 `attemptsToday`）只有 `lastAttemptDate`，而旧代码把它当「当天已完成」的账写。
    // 这里折成 `lastSuccessDate`：否则升级那天会重打一遍。
    if value.get("attemptsToday").is_none() {
        state.last_success_date = state.last_attempt_date.clone();
    }
    state
}

/// 先写临时文件再改名 —— 半截文件会让「今天签过没」永远判错。
pub(super) fn write_state(data_dir: &Path, state: &CheckinState) -> std::io::Result<()> {
    let target = state_path(data_dir);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = target.with_extension(format!("{}.tmp", std::process::id()));
    let body = json!({
        "lastSuccessDate": state.last_success_date,
        "lastAttemptDate": state.last_attempt_date,
        "attemptsToday": state.attempts_today,
        "retryAfterMs": state.retry_after_ms,
    });
    std::fs::write(&temporary, format!("{}\n", serde_json::to_string_pretty(&body)?))?;
    std::fs::rename(&temporary, &target)
}

/// 跨天就复位计数与退避（`lastSuccessDate` 留着不碍事，判据只比当天）。
pub(super) fn roll_day_if_needed(state: &mut CheckinState, date: &str) {
    if state.last_attempt_date.as_deref() == Some(date) {
        return;
    }
    state.attempts_today = 0;
    state.retry_after_ms = 0;
}

/// 今天还要不要发请求 —— **只看 success**。
///
/// 旧状态文件的兼容在 `read_state` 里做（把 `lastAttemptDate` 折成 success），
/// 不放在这里：否则「新格式今天试过但没成」会跟「旧格式今天已完成」长得一模一样。
pub(super) fn satisfied_today(state: &CheckinState, date: &str) -> bool {
    state.last_success_date.as_deref() == Some(date)
}
