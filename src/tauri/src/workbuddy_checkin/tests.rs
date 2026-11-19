//! T-356 的纯函数单测（T-408 补状态账的三条）。
//!
//! 全部喂边界值、不读时钟、不发请求 —— HTTP 与线程循环留在父模块里由真机验。
//!
//! T-408 把时钟/窗口拆到了 `schedule`、状态账拆到了 `state`，两边都要 glob 进来。
use super::schedule::*;
use super::state::*;
use super::*;

/// 2026-11-17 00:00:00 UTC = 北京 08:00（`DateTimeOffset` 实算 1794873600000）。
const BEIJING_0800_UTC_MS: i64 = 1_794_873_600_000;

#[test]
fn t356_beijing_clock_shifts_by_eight_hours() {
    let (date, minutes) = beijing_clock(BEIJING_0800_UTC_MS).expect("clock");
    assert_eq!(date, "2026-11-17");
    assert_eq!(minutes, 8 * 60);
    // 差一分钟就还没到 08:00。
    let (_, early) = beijing_clock(BEIJING_0800_UTC_MS - 60_000).expect("clock");
    assert_eq!(early, 8 * 60 - 1);
}

#[test]
fn t356_delay_is_stable_per_date_and_within_bounds() {
    for date in ["2026-11-17", "2026-11-18", "2027-01-01"] {
        let first = delay_minutes_for(date);
        assert_eq!(first, delay_minutes_for(date), "同一天必须恒定");
        assert!((1..=MAX_DELAY_MINUTES).contains(&first), "错开值越界: {first}");
    }
}

#[test]
fn t356_should_fire_only_after_start_plus_delay() {
    let date = "2026-11-17";
    let delay = delay_minutes_for(date);
    // 08:00 + delay 的那一分钟：到点。
    let fire_at = BEIJING_0800_UTC_MS + i64::from(delay) * 60_000;
    assert!(should_fire(fire_at));
    // 08:00 整点本身：没到。
    assert!(!should_fire(BEIJING_0800_UTC_MS));
}

#[test]
fn t356_endpoint_strips_v2_suffix() {
    assert_eq!(
        endpoint_of("https://copilot.tencent.com/v2"),
        "https://copilot.tencent.com"
    );
    assert_eq!(
        endpoint_of("https://copilot.tencent.com/v2/"),
        "https://copilot.tencent.com"
    );
    assert_eq!(
        endpoint_of("https://copilot.tencent.com"),
        "https://copilot.tencent.com"
    );
}

#[test]
fn t356_expires_at_prefers_absolute_then_relative() {
    let now = 1_000_000_000_000;
    // 毫秒级绝对时刻原样认。
    let absolute = json!({ "expiresAt": 1_700_000_000_000i64 });
    assert_eq!(expires_at_of(&absolute, now, None), Some(1_700_000_000_000));
    // 秒级绝对时刻补成毫秒。
    let seconds = json!({ "expiresAt": 1_700_000_000i64 });
    assert_eq!(expires_at_of(&seconds, now, None), Some(1_700_000_000_000));
    // 相对秒按 now 推算。
    let relative = json!({ "expiresIn": 60 });
    assert_eq!(expires_at_of(&relative, now, None), Some(now + 60_000));
    // 都没有就用兜底。
    assert_eq!(expires_at_of(&json!({}), now, Some(42)), Some(42));
    // 脏值不认。
    assert_eq!(expires_at_of(&json!({ "expiresAt": "abc" }), now, None), None);
}

#[test]
fn t356_token_stale_keeps_five_minute_margin() {
    let at = 1_000_000;
    assert!(!token_stale(Some(at), at - REFRESH_AHEAD_MS - 1));
    assert!(token_stale(Some(at), at - REFRESH_AHEAD_MS));
    // 没写到期时刻 = 长期有效，不动它。
    assert!(!token_stale(None, 9_999_999_999));
}

#[test]
fn t356_pick_filters_by_builtin_token_and_switch() {
    let store = json!({
        "state": {
            "providers": [
                { "id": "a", "builtinId": "workbuddy", "oauth": { "accessToken": "t" } },
                { "id": "b", "builtinId": "workbuddy-ai", "oauth": { "accessToken": "t", "autoCheckin": false } },
                { "id": "c", "builtinId": "workbuddy", "oauth": { "accessToken": "" } },
                { "id": "d", "builtinId": "openai", "oauth": { "accessToken": "t" } },
                { "id": "e", "builtinId": "workbuddy", "oauth": { "accessToken": "t", "autoCheckin": true } }
            ]
        }
    });
    let picked: Vec<String> = pick_checkin_providers(&store)
        .iter()
        .map(|p| text(p.get("id")).to_string())
        .collect();
    // b 显式关掉、c 没 token、d 不是 workbuddy → 只剩 a / e。
    assert_eq!(picked, vec!["a".to_string(), "e".to_string()]);
}

#[test]
fn t356_pick_handles_missing_state() {
    assert!(pick_checkin_providers(&JsonValue::Null).is_empty());
    assert!(pick_checkin_providers(&json!({ "state": {} })).is_empty());
}

#[test]
fn t356_classify_maps_codes() {
    assert_eq!(classify_checkin(true, 0), CheckinOutcome::Claimed);
    // 10001 即使 HTTP 非 2xx 也算「今天已签」—— 服务端就爱这么回。
    assert_eq!(classify_checkin(false, CODE_ALREADY), CheckinOutcome::Already);
    assert_eq!(classify_checkin(true, 500), CheckinOutcome::Failed);
    assert_eq!(classify_checkin(false, 0), CheckinOutcome::Failed);
}

#[test]
fn t356_host_of_handles_scheme_and_path() {
    assert_eq!(host_of("https://copilot.tencent.com/v2"), "copilot.tencent.com");
    assert_eq!(host_of("copilot.tencent.com"), "copilot.tencent.com");
}

#[test]
fn t356_state_round_trip() {
    let dir = std::env::temp_dir().join(format!("wc-t356-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");

    assert_eq!(read_state(&dir), CheckinState::default());
    let state = CheckinState {
        last_success_date: Some("2026-11-17".into()),
        last_attempt_date: Some("2026-11-17".into()),
        attempts_today: 2,
        retry_after_ms: 1_800_000,
    };
    write_state(&dir, &state).expect("write");
    assert_eq!(read_state(&dir), state);

    // 坏文件当「今天还没签」，不能让整个调度器卡死。
    std::fs::write(state_path(&dir), "{ not json").expect("write broken");
    assert_eq!(read_state(&dir), CheckinState::default());

    let _ = std::fs::remove_dir_all(&dir);
}

/// T-408：升级前的旧状态只有 `lastAttemptDate`，今天写着今天就不该重打。
#[test]
fn t408_legacy_state_does_not_recheckin() {
    let dir = std::env::temp_dir().join(format!("wc-t408-legacy-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    std::fs::write(state_path(&dir), r#"{ "lastAttemptDate": "2026-11-19" }"#).expect("write");

    let state = read_state(&dir);
    // 旧格式只有 `lastAttemptDate`：读的时候折成 success，不能当天重打。
    assert_eq!(state.last_success_date.as_deref(), Some("2026-11-19"));
    assert_eq!(state.attempts_today, 0);
    assert!(satisfied_today(&state, "2026-11-19"), "旧状态当天已尝试 = 视作已签");
    assert!(!satisfied_today(&state, "2026-11-20"), "到第二天必须重新判");

    let _ = std::fs::remove_dir_all(&dir);
}

/// T-408：判据是 success，失败后必须还能再试。
#[test]
fn t408_satisfied_only_after_success() {
    let mut state = CheckinState::default();
    // 今天只是试过、没成 —— 不满足，可以重试。
    state.last_attempt_date = Some("2026-11-19".into());
    state.attempts_today = 1;
    state.retry_after_ms = 1_000;
    assert!(!satisfied_today(&state, "2026-11-19"));
    // 签成了就不再见猎。
    state.last_success_date = Some("2026-11-19".into());
    assert!(satisfied_today(&state, "2026-11-19"));
    // 到了第二天重新算。
    assert!(!satisfied_today(&state, "2026-11-20"));
}

/// T-408：跨天把计数与退避清掉，`lastSuccessDate` 保留不影响判据。
#[test]
fn t408_roll_day_resets_attempts_and_backoff() {
    let mut state = CheckinState {
        last_success_date: Some("2026-11-18".into()),
        last_attempt_date: Some("2026-11-18".into()),
        attempts_today: MAX_ATTEMPTS_PER_DAY,
        retry_after_ms: i64::MAX / 2,
    };
    // 同一天不动它，否则退避就被自己的 tick 抹了。
    roll_day_if_needed(&mut state, "2026-11-18");
    assert_eq!(state.attempts_today, MAX_ATTEMPTS_PER_DAY);
    assert_eq!(state.retry_after_ms, i64::MAX / 2);
    // 跨天清。
    roll_day_if_needed(&mut state, "2026-11-19");
    assert_eq!(state.attempts_today, 0);
    assert_eq!(state.retry_after_ms, 0);
}
