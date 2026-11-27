//! `memory_organization` 的单元测试（T-082）。
//!
//! 单独成文件是为了让 `memory_organization.rs` 本身留在 520 行硬线内
//! （主体 ~400 行，测试 ~150 行，合起来 548 会超线）。
//!
//! 所有判据都做了**反向验证**：注释里写了「怎么改回去会变红」的那几条，
//! 实际都跑过一遍确认会红，不是照着写的。

use super::*;

fn settings_object(state: JsonValue) -> JsonValue {
    json!({ "state": state, "version": 41 })
}

// ── parse_settings ──

/// 没有持久化记录（用户从没动过设置）→ 默认值。
#[test]
fn missing_settings_use_defaults() {
    assert_eq!(parse_settings(None), OrgSettings::default());
    assert_eq!(parse_settings(Some(&JsonValue::Null)), OrgSettings::default());
    // 有记录但没有 state 字段
    assert_eq!(
        parse_settings(Some(&json!({ "version": 41 }))),
        OrgSettings::default()
    );
}

/// 反向验证：把 `!matches!(..., false)` 改成 `true`，这条必须变红。
#[test]
fn only_explicit_false_disables() {
    let off = parse_settings(Some(&settings_object(json!({
        "memoryOrganizationEnabled": false
    }))));
    assert!(!off.enabled);

    // 缺字段 ≠ 关闭（旧实现是 `!== false`，不是 `=== true`）
    let missing = parse_settings(Some(&settings_object(json!({}))));
    assert!(missing.enabled);

    // null 也不算关闭
    let nulled = parse_settings(Some(&settings_object(json!({
        "memoryOrganizationEnabled": null
    }))));
    assert!(nulled.enabled);
}

/// 反向验证：把 `Some("startup")` 改成 `_ => Schedule::Startup`，这条必须变红。
#[test]
fn schedule_defaults_to_nightly() {
    let startup = parse_settings(Some(&settings_object(json!({
        "memoryOrganizationSchedule": "startup"
    }))));
    assert_eq!(startup.schedule, Schedule::Startup);

    for raw in [json!("nightly"), json!("whatever"), json!(null), json!(1)] {
        let parsed = parse_settings(Some(&settings_object(json!({
            "memoryOrganizationSchedule": raw
        }))));
        assert_eq!(parsed.schedule, Schedule::Nightly, "raw={raw}");
    }
}

/// 反向验证：把 `parse_hhmm` 改成恒返回 `Some(0)`，`23:30` 那条必须变红。
#[test]
fn nightly_time_parses_to_minutes() {
    let cases = [
        ("00:00", 0),
        ("09:05", 9 * 60 + 5),
        ("23:59", 23 * 60 + 59),
        ("12:00", 720),
    ];
    for (text, expected) in cases {
        let parsed = parse_settings(Some(&settings_object(json!({
            "memoryOrganizationNightlyTime": text
        }))));
        assert_eq!(parsed.nightly_minute, expected, "text={text}");
    }
}

/// 形状不合法的一律回落 `00:00`。
///
/// 旧实现正则会放过 `"99:99"`，这里额外做范围校验 —— 差异是刻意的，
/// 见 `parse_hhmm` 的注释。
#[test]
fn invalid_nightly_time_falls_back() {
    for text in ["", "0:00", "00:0", "0000", "00-00", "99:99", "12:60", "ab:cd"] {
        let parsed = parse_settings(Some(&settings_object(json!({
            "memoryOrganizationNightlyTime": text
        }))));
        assert_eq!(parsed.nightly_minute, 0, "text={text}");
    }
}

// ── should_fire_startup ──

fn startup_settings(enabled: bool) -> OrgSettings {
    OrgSettings {
        enabled,
        schedule: Schedule::Startup,
        nightly_minute: 0,
    }
}

/// 反向验证：把 `>=` 改成 `>`，正好 20 小时那条必须变红。
#[test]
fn startup_fires_after_throttle_window() {
    let throttle = STARTUP_THROTTLE.as_millis() as i64;
    let settings = startup_settings(true);
    let last = 1_700_000_000_000;
    // 差 1 毫秒：不跑
    assert!(!should_fire_startup(&settings, last, last + throttle - 1));
    // 正好等于：跑（`>=`）
    assert!(should_fire_startup(&settings, last, last + throttle));
    // 超过：跑
    assert!(should_fire_startup(&settings, last, last + throttle + 1));
}

/// 从来没跑过（水位线 0）→ 立刻该跑。
#[test]
fn startup_fires_when_never_ran() {
    let settings = startup_settings(true);
    assert!(should_fire_startup(&settings, 0, 1_700_000_000_000));
}

/// 反向验证：去掉 `!settings.enabled` 判断，这条必须变红。
#[test]
fn startup_never_fires_when_disabled_or_nightly() {
    let now = 1_700_000_000_000_i64;
    // 关掉
    assert!(!should_fire_startup(&startup_settings(false), 0, now));
    // 每日模式不走启动检查
    let nightly = OrgSettings {
        enabled: true,
        schedule: Schedule::Nightly,
        nightly_minute: 0,
    };
    assert!(!should_fire_startup(&nightly, 0, now));
}

/// 系统时间往回调不该额外触发。
///
/// 这条在开发时**真的红过**：`i64::saturating_sub` 只在 i64 边界饱和，
/// `now - last` 为负时是合法 i64，再 `as u64` 会变成天文数字，
/// 「节流」反而判成「该跑」。修法是先 `.max(0)` 再转。
#[test]
fn startup_ignores_clock_rollback() {
    let settings = startup_settings(true);
    let now = 1_700_000_000_000_i64;
    assert!(!should_fire_startup(&settings, now + 3_600_000, now));
}

// ── crossed_target ──

/// 反向验证：把 `prev_mod < target_mod` 改成 `<=`，左端点那条必须变红。
#[test]
fn crossed_target_is_left_open_right_closed() {
    let target = 720; // 12:00
    // 正好在左端点：不触发（上一轮已经处理过这一分钟）
    assert!(!crossed_target(target, target + 10, target));
    // 正好在右端点：触发
    assert!(crossed_target(target - 10, target, target));
    // 目标在区间内
    assert!(crossed_target(target - 10, target + 10, target));
    // 目标在区间外
    assert!(!crossed_target(target + 10, target + 20, target));
    assert!(!crossed_target(target - 20, target - 10, target));
}

/// 反向验证：把跨午夜的 `||` 改成 `&&`，这两条必须变红。
///
/// 这是旧实现 tick 路径的真实 bug：`target <= now` 在 `now` 只有个位数（00:03）
/// 时对 `target = 0` 成立，但对 `target = 1439` 就不成立 ——
/// 23:59 那个目标跨午夜后永远触发不了。
#[test]
fn crossed_target_handles_midnight() {
    // 23:58 → 00:03，跨过 00:00
    assert!(crossed_target(1438, 3, 0));
    // 23:58 → 00:03，也跨过 23:59
    assert!(crossed_target(1438, 3, 1439));
    // 23:58 → 00:03，不跨过 12:00
    assert!(!crossed_target(1438, 3, 720));
    // 23:58 → 00:03，不跨过 23:57（在左端点之前）
    assert!(!crossed_target(1438, 3, 1437));
}

/// 两次采样同一分钟（30 秒 poll 可能踩到同一分钟）不该重复触发。
#[test]
fn same_minute_never_crosses() {
    assert!(!crossed_target(600, 600, 600));
    assert!(!crossed_target(600, 600, 601));
}

/// 反向验证：去掉 `prev_mod == now_mod` 短路，这条会变红（已实测）。
///
/// 因为 `prev == now` 且 `prev == target` 时，`prev < now` 分支不成立，
/// 会掉进跨午夜分支算出 `target <= now` 为真 —— 每分钟都触发一次。
#[test]
fn same_minute_does_not_double_fire_on_target() {
    assert!(!crossed_target(0, 0, 0));
    assert!(!crossed_target(1439, 1439, 1439));
}

// ── 与渲染层真实持久化形状的联调 ──

/// 拿渲染层实际写出来的形状跑一遍：`{ state: {...}, version: 41 }`。
#[test]
fn parses_renderer_persist_shape() {
    let persisted = json!({
        "state": {
            "memoryOrganizationEnabled": true,
            "memoryOrganizationSchedule": "nightly",
            "memoryOrganizationNightlyTime": "02:30",
            "themeMode": "dark"
        },
        "version": 41
    });
    let settings = parse_settings(Some(&persisted));
    assert!(settings.enabled);
    assert_eq!(settings.schedule, Schedule::Nightly);
    assert_eq!(settings.nightly_minute, 2 * 60 + 30);
}

/// 水位线的三种合法形态都要读得出来。
#[test]
fn watermark_accepts_number_and_string() {
    let mut map = serde_json::Map::new();
    map.insert(WATERMARK_CONFIG_KEY.into(), json!(1_700_000_000_000_i64));
    assert_eq!(read_watermark(&map), 1_700_000_000_000);

    map.insert(WATERMARK_CONFIG_KEY.into(), json!("1700000000001"));
    assert_eq!(read_watermark(&map), 1_700_000_000_001);

    // 缺键 / 非法值都按 0
    assert_eq!(read_watermark(&serde_json::Map::new()), 0);
    map.insert(WATERMARK_CONFIG_KEY.into(), json!("nope"));
    assert_eq!(read_watermark(&map), 0);
}

/// `local_now` 在本机必须可用，且 `minute_of_day` 落在合法区间。
#[test]
fn local_now_is_sane() {
    let stamp = local_now().expect("本地时间读不到，调度器永远不触发");
    // 一天 1440 分钟；越界说明 `wHour * 60 + wMinute` 算错了
    assert!((0..1440).contains(&stamp.minute_of_day));
    assert!(stamp.year >= 2020, "年份离谱: {}", stamp.year);
    assert!((1..=12).contains(&stamp.month));
    assert!((1..=31).contains(&stamp.day));
}
