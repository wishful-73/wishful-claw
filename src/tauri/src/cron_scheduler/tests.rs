    use super::*;
    use chrono::{Local, TimeZone};

    const MINUTE: i64 = 60_000;

    fn job(schedule: JsonValue, last: Option<i64>) -> JsonValue {
        json!({
            "id": "j1",
            "name": "n",
            "prompt": "p",
            "schedule": schedule,
            "last_fired_at": last,
        })
    }

    #[test]
    fn five_field_expression_is_padded_with_seconds() {
        // cron crate 从「秒」起算，5 段必须补成 6 段才解析得动。
        // 这条错了的表现是「cron 型任务永远不触发」，而且一声不吭。
        assert_eq!(normalize_expr("* * * * *"), "0 * * * * *");
        assert_eq!(normalize_expr("0 9 * * *"), "0 0 9 * * *");
        assert_eq!(normalize_expr("0 0 9 * * *"), "0 0 9 * * *");
    }

    #[test]
    fn every_first_run_waits_one_period() {
        let j = job(json!({ "kind": "every", "every": MINUTE }), None);
        assert_eq!(next_fire_at(&j, 1_000_000), Some(1_000_000 + MINUTE));
    }

    #[test]
    fn every_fresh_job_anchors_on_created_at_not_now() {
        // 这条是「第一次触发永远不发生」的回归：锚点必须是 created_at。
        // 若退回 now，每轮扫描都算出「还差 60 秒」，80 秒后依然不触发。
        let created = 1_000_000i64;
        let mut j = job(json!({ "kind": "every", "every": MINUTE }), None);
        j["created_at"] = json!(created);

        // 创建后 80 秒：边界 created+60s 已经过去 ⇒ 到期，该触发。
        let next = next_fire_at(&j, created + 80_000).expect("必须有下次");
        assert_eq!(next, created + MINUTE);
        assert!(next <= created + 80_000, "到期就该判成到期，不能一直往后推");
    }

    #[test]
    fn every_fires_exactly_on_the_boundary() {
        // 恰好在整周期上时 `next == now`，scan 的判定是 `next > now` 才跳过，
        // 所以这一轮必须触发。
        let created = 1_000_000i64;
        let mut j = job(json!({ "kind": "every", "every": MINUTE }), None);
        j["created_at"] = json!(created);
        assert_eq!(
            next_fire_at(&j, created + MINUTE),
            Some(created + MINUTE),
            "边界时刻必须算作到期"
        );
    }

    #[test]
    fn every_after_firing_waits_a_full_period() {
        // 刚触发过（last == now）不能立刻再触发，要等一个完整周期。
        let j = job(json!({ "kind": "every", "every": MINUTE }), Some(5_000_000));
        assert_eq!(next_fire_at(&j, 5_000_000), Some(5_000_000 + MINUTE));
    }

    #[test]
    fn every_keeps_phase_when_not_due() {
        // 上次 1000，周期 60s，现在只过了 20s → 下次仍是 1060。
        let j = job(json!({ "kind": "every", "every": MINUTE }), Some(1000));
        assert_eq!(next_fire_at(&j, 21_000), Some(1000 + MINUTE));
    }

    #[test]
    fn every_backlog_is_replayed_once_not_per_period() {
        // 上次 0，周期 60s，现在过了 3.5 个周期。`next` 只有 `last + every` 一个值，
        // 所以只补跑**一次**；若按「往前推 N 格」实现，这里会一次炸出三个会话。
        let j = job(json!({ "kind": "every", "every": MINUTE }), Some(0));
        assert_eq!(next_fire_at(&j, 3 * MINUTE + 30_000), Some(MINUTE));
    }

    #[test]
    fn every_treats_clock_going_backwards_as_now() {
        // last 在未来（改过系统时间 / 数据异常）：按 now 起算，不能永远不触发。
        let j = job(json!({ "kind": "every", "every": MINUTE }), Some(10 * MINUTE));
        assert_eq!(next_fire_at(&j, 0), Some(MINUTE));
    }

    #[test]
    fn every_rejects_non_positive_interval() {
        let j = job(json!({ "kind": "every", "every": 0 }), None);
        assert_eq!(next_fire_at(&j, 1000), None);
    }

    #[test]
    fn at_fires_when_due_and_never_again_after_firing() {
        let due = job(json!({ "kind": "at", "at": "2026-11-10T08:00" }), None);
        let at = parse_at(&json!("2026-11-10T08:00")).unwrap();
        assert_eq!(next_fire_at(&due, at - 1), Some(at));
        assert_eq!(next_fire_at(&due, at), Some(at));
        // 已经跑过 → 不再触发，哪怕 enabled 还是 1。
        let fired = job(json!({ "kind": "at", "at": at }), Some(at));
        assert_eq!(next_fire_at(&fired, at + MINUTE), None);
    }

    #[test]
    fn at_accepts_number_and_plain_date() {
        assert_eq!(parse_at(&json!(123456)), Some(123456));
        assert_eq!(parse_at(&json!("123456")), Some(123456));
        let midnight = parse_at(&json!("2026-11-10")).unwrap();
        assert_eq!(
            Local.timestamp_millis_opt(midnight).single().unwrap(),
            Local
                .with_ymd_and_hms(2026, 11, 10, 0, 0, 0)
                .earliest()
                .unwrap()
        );
    }

    #[test]
    fn cron_does_not_drift_when_anchored_on_created_at() {
        // 每分钟一次，创建于 12:00:10。到 12:01:05 扫描时，算出的下一次
        // 必须还是 **12:01:00**（已到期 → 触发），不能滚成 12:02:00。
        // 用「每轮都变的 now」当锚点正是这个 bug：整点会被逐步推后、永远错过。
        let created = parse_at(&json!("2026-11-10T12:00:10")).unwrap();
        let mut j = job(json!({ "kind": "cron", "expr": "* * * * *" }), None);
        j["created_at"] = json!(created);

        let next = next_fire_at(&j, created + 55_000).unwrap();
        assert_eq!(next, parse_at(&json!("2026-11-10T12:01")).unwrap());
        assert!(next <= created + 55_000, "12:01:00 已过，必须判成到期");
    }

    #[test]
    fn cron_expression_is_strictly_later_than_base() {
        // 每分钟一次：base 落在整分上时，结果必须是下一分钟（`after` 是严格大于）。
        let base = parse_at(&json!("2026-11-10T08:00")).unwrap();
        let next = next_cron("* * * * *", "", base).unwrap();
        assert_eq!(next - base, MINUTE);
    }

    #[test]
    fn cron_expression_honours_named_timezone() {
        // 同一个表达式在 UTC+8 本地和 UTC 下算出的「下一次」必须差 8 小时。
        let base = parse_at(&json!("2026-11-10T08:00")).unwrap();
        let local = next_cron("0 9 * * *", "", base).unwrap();
        let utc = next_cron("0 9 * * *", "UTC", base).unwrap();
        let offset = (utc - local).abs();
        assert_eq!(
            offset % (24 * 60 * MINUTE),
            8 * 60 * MINUTE,
            "Asia/Shanghai 与 UTC 的每日 9:00 应相差 8 小时（local={local} utc={utc}）"
        );
    }

    #[test]
    fn broken_cron_expression_yields_none_not_panic() {
        assert_eq!(next_cron("not a cron", "", 0), None);
    }

    #[test]
    fn fire_event_carries_every_field_the_renderer_reads() {
        let j = job(
            json!({ "kind": "every", "every": MINUTE }),
            None,
        );
        let event = build_fire_event(&j, "f1", 999);

        // `prepareRunEvent` 直接读这些字段决定分支，少一个就走错路。
        for key in [
            "jobId",
            "fireId",
            "sessionId",
            "scope",
            "projectId",
            "outputMode",
            "reuseSessionId",
            "runMode",
            "name",
            "prompt",
            "agentId",
            "model",
            "thinkingEnabled",
            "reasoningEffort",
            "workingFolder",
            "sshConnectionId",
            "firedAt",
            "deliveryMode",
            "deliveryTarget",
            "deleteAfterRun",
            "maxIterations",
            "pluginId",
            "pluginType",
            "pluginChatId",
        ] {
            assert!(
                event.get(key).is_some(),
                "cron:fire 缺字段 `{key}` —— 渲染层会走错分支"
            );
        }
        assert_eq!(event["jobId"], "j1");
        assert_eq!(event["fireId"], "f1");
        assert_eq!(event["firedAt"], 999);
    }

    #[test]
    fn fire_event_fills_defaults_for_blank_columns() {
        let mut j = job(json!({ "kind": "every", "every": MINUTE }), None);
        // worker 老数据里这几列可能是空串 —— 空串在渲染层 `?? ` 兜不住。
        j["scope"] = json!("");
        j["output_mode"] = json!("");
        let event = build_fire_event(&j, "f1", 0);
        assert_eq!(event["scope"], "global");
        assert_eq!(event["outputMode"], "new_session");
        assert_eq!(event["runMode"], "background");
        assert_eq!(event["deliveryMode"], "desktop");
    }

    #[test]
    fn fire_event_maps_snake_case_worker_columns() {
        let j = json!({
            "id": "j9",
            "name": "晨报",
            "prompt": "写摘要",
            "schedule_json": "{\"kind\":\"cron\",\"expr\":\"0 8 * * *\"}",
            "output_mode": "reuse_session",
            "reuse_session_id": "s1",
            "project_id": "p1",
            "delete_after_run": true,
            "max_iterations": 5,
        });
        let row = crate::cron::row_to_job(&j);
        let event = build_fire_event(&row, "f2", 1);
        assert_eq!(event["outputMode"], "reuse_session");
        assert_eq!(event["reuseSessionId"], "s1");
        assert_eq!(event["projectId"], "p1");
        assert_eq!(event["deleteAfterRun"], true);
        assert_eq!(event["maxIterations"], 5);
    }
