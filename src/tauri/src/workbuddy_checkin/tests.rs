//! T-356 的纯函数单测。
//!
//! 全部喂边界值、不读时钟、不发请求 —— HTTP 与线程循环留在 `mod.rs` 里由真机验。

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

    assert_eq!(read_last_attempt(&dir), None);
    write_last_attempt(&dir, "2026-11-17").expect("write");
    assert_eq!(read_last_attempt(&dir).as_deref(), Some("2026-11-17"));

    // 坏文件当「今天还没签」，不能让整个调度器卡死。
    std::fs::write(state_path(&dir), "{ not json").expect("write broken");
    assert_eq!(read_last_attempt(&dir), None);

    let _ = std::fs::remove_dir_all(&dir);
}
