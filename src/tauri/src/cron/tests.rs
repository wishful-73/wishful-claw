    use super::*;

    #[test]
    fn schedule_json_string_becomes_object() {
        let row = json!({
            "id": "j1",
            "name": "n",
            "schedule_json": "{\"kind\":\"every\",\"every\":60000}"
        });
        let job = row_to_job(&row);
        assert!(job["schedule"].is_object(), "schedule 必须是对象，否则 asCronJob 会丢掉整行");
        assert_eq!(job["schedule"]["kind"], "every");
        assert_eq!(job["schedule"]["every"], 60000);
    }

    #[test]
    fn schedule_json_object_is_kept() {
        let row = json!({ "id": "j2", "schedule_json": { "kind": "at", "at": 123 } });
        let job = row_to_job(&row);
        assert_eq!(job["schedule"]["kind"], "at");
    }

    #[test]
    fn double_encoded_schedule_json_is_decoded() {
        // 历史数据 / 旧 `cron:add` 的子产物：库里存的文本自己还带一层引号。
        // 只剥一层的实现会在这里拿到**字符串**，`schedule.kind` 变 undefined，
        // 调度器算不出下次触发时刻 —— 自动化任务静默失效。
        let inner = json!({ "kind": "cron", "expr": "0 8 * * *" });
        let once = serde_json::to_string(&inner).unwrap();
        let twice = serde_json::to_string(&once).unwrap();
        let row = json!({ "id": "j4", "schedule_json": twice });

        let job = row_to_job(&row);
        assert!(job["schedule"].is_object(), "双重编码也要还原成对象");
        assert_eq!(job["schedule"]["kind"], "cron");
        assert_eq!(job["schedule"]["expr"], "0 8 * * *");
    }

    #[test]
    fn schedule_that_decodes_to_a_scalar_yields_empty_object() {
        // `"123"` 剥一层是数字，不是调度规则 —— 给 `{}`，别让调度器去猜。
        let row = json!({ "id": "j5", "schedule_json": "\"123\"" });
        let job = row_to_job(&row);
        assert!(job["schedule"].is_object());
        assert_eq!(job["schedule"].as_object().unwrap().len(), 0);
    }

    #[test]
    fn broken_schedule_json_yields_empty_object_not_drop() {
        // 解析失败时给 `{}`：渲染层的 `!record.schedule` 对 `{}` 为假，
        // 所以任务**还留在列表里**，只是调度规则显示不出来。
        let row = json!({ "id": "j3", "schedule_json": "not-json" });
        let job = row_to_job(&row);
        assert!(job["schedule"].is_object());
        assert_eq!(job["schedule"].as_object().unwrap().len(), 0);
    }

    #[test]
    fn non_object_row_passes_through() {
        let job = row_to_job(&json!("weird"));
        assert_eq!(job, json!("weird"));
    }

    #[test]
    fn patch_translates_schedule_to_schedule_json() {
        let patch = json!({ "name": "x", "schedule": { "kind": "cron", "expr": "* * * * *" } });
        let db = patch_to_db(&patch);
        assert!(db.get("schedule").is_none(), "`schedule` 必须被移除");
        assert_eq!(db["scheduleJson"]["expr"], "* * * * *");
        assert_eq!(db["name"], "x");
    }

    #[test]
    fn generate_id_is_unique_enough() {
        let a = generate_id();
        let b = generate_id();
        assert_ne!(a, b);
    }
