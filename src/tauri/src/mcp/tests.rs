    use super::*;

    fn user_server(id: &str) -> JsonValue {
        json!({ "id": id, "name": id, "enabled": true, "transport": "stdio", "createdAt": 0 })
    }

    fn override_record(enabled: bool) -> JsonValue {
        json!({
            "id": BUILTIN_CODEGRAPH_SERVER_ID,
            "name": "代码图谱",
            "enabled": enabled,
            "transport": "stdio",
            "command": "",
            "createdAt": 0
        })
    }

    /// 一个假的引擎绝对路径，代表「引擎已装」。
    fn engine() -> Option<&'static Path> {
        Some(Path::new(r"D:\data\plugins\codegraph\bin\codegraph.exe"))
    }

    #[test]
    fn engine_missing_means_no_builtin_entry() {
        let merged = merge_servers(&[user_server("a")], None);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0]["id"], "a");
    }

    #[test]
    fn engine_missing_still_filters_override_record() {
        // 这是旧实现注释点名的坑：引擎没装时 builtins 为空、builtin_ids 为空集合，
        // 只靠集合过滤会让那条 override 记录漏成「用户自建 server」。
        let merged = merge_servers(&[override_record(true), user_server("a")], None);
        let ids: Vec<&str> = merged
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["a"], "override 记录必须被剔掉，一个都不能漏");
    }

    #[test]
    fn builtin_entry_comes_first_and_defaults_enabled() {
        let merged = merge_servers(&[user_server("a")], engine());
        let ids: Vec<&str> = merged
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec![BUILTIN_CODEGRAPH_SERVER_ID, "a"]);
        assert_eq!(merged[0]["enabled"], true, "没记录时默认启用");
        assert_eq!(merged[0]["transport"], "stdio");
        assert_eq!(
            merged[0]["command"],
            engine().unwrap().to_string_lossy().as_ref(),
            "command 必须是绝对路径，不能留空"
        );
    }

    #[test]
    fn builtin_respects_persisted_override_switch() {
        let merged = merge_servers(&[override_record(false)], engine());
        assert_eq!(merged.len(), 1, "override 记录本身不能变成第二条");
        assert_eq!(merged[0]["id"], BUILTIN_CODEGRAPH_SERVER_ID);
        assert_eq!(merged[0]["enabled"], false, "开关以持久化记录为准");
    }

    #[test]
    fn legacy_id_is_migrated_and_flagged() {
        let legacy = json!({ "id": LEGACY_BUILTIN_CODEGRAPH_SERVER_ID, "enabled": false });
        let (out, needs_write) = migrate_legacy_id(vec![legacy, user_server("a")]);
        assert!(needs_write, "迁移过就必须写回");
        assert_eq!(out[0]["id"], BUILTIN_CODEGRAPH_SERVER_ID);
        assert_eq!(out[0]["enabled"], false, "迁移只改 id，不能顺手改开关");
        assert_eq!(out[1]["id"], "a", "别的条目原样不动");
    }

    #[test]
    fn no_legacy_id_means_no_write() {
        let (out, needs_write) = migrate_legacy_id(vec![user_server("a")]);
        assert!(!needs_write, "没迁移就不该写盘");
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn migrated_legacy_record_is_treated_as_override() {
        // 迁移 + 合并串起来：改名之后那条记录必须被内置项消费掉，不能再漏一条出来。
        let (migrated, _) = migrate_legacy_id(vec![override_record(false)]);
        let merged = merge_servers(&migrated, engine());
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0]["enabled"], false);
    }

    #[test]
    fn load_persisted_returns_empty_on_bad_input() {
        let dir = std::env::temp_dir().join("wishful-mcp-test-bad");
        let _ = std::fs::create_dir_all(&dir);

        let missing = dir.join("nope.json");
        assert_eq!(load_persisted(&missing).0.len(), 0, "文件不存在");

        let not_array = dir.join("obj.json");
        std::fs::write(&not_array, "{\"a\":1}").unwrap();
        assert_eq!(load_persisted(&not_array).0.len(), 0, "不是数组");

        let broken = dir.join("broken.json");
        std::fs::write(&broken, "not json").unwrap();
        assert_eq!(load_persisted(&broken).0.len(), 0, "坏 JSON");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_persisted_reads_array() {
        let dir = std::env::temp_dir().join("wishful-mcp-test-ok");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("mcp-servers.json");
        std::fs::write(&file, r#"[{"id":"x","enabled":true}]"#).unwrap();

        let (servers, needs_write) = load_persisted(&file);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["id"], "x");
        assert!(!needs_write);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_persisted_drops_empty_objects_and_flags_write() {
        // T-231：实测 `.wishful-claw-dev/mcp-servers.json` 里有 10 条 `{}`。
        // `{}` 是合法对象，旧的 `is_object()` 判据放行，于是它们变成
        // 「UI 看不见、按 id 又删不掉」的僵尸项。必须过滤并标脏写回。
        let dir = std::env::temp_dir().join("wishful-mcp-test-empty-obj");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("mcp-servers.json");
        std::fs::write(&file, r#"[{},{},{},{"id":"keep","enabled":true}]"#).unwrap();

        let (servers, needs_write) = load_persisted(&file);
        assert_eq!(servers.len(), 1, "3 条空壳必须全丢掉");
        assert_eq!(servers[0]["id"], "keep");
        assert!(needs_write, "丢过东西就必须标脏，让调用方写回自愈");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_persisted_drops_objects_without_usable_id() {
        // 有键但没 id（或 id 为空串）同样删不掉 —— `mcp:remove` 按 id 匹配。
        let dir = std::env::temp_dir().join("wishful-mcp-test-no-id");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("mcp-servers.json");
        std::fs::write(
            &file,
            r#"[{"name":"a"},{"id":""},{"id":null},{"id":"ok","enabled":true}]"#,
        )
        .unwrap();

        let (servers, needs_write) = load_persisted(&file);
        assert_eq!(servers.len(), 1, "无 id / 空 id / null id 都要丢掉");
        assert_eq!(servers[0]["id"], "ok");
        assert!(needs_write);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_persisted_drops_null_entries_and_flags_write() {
        // 2026-11-09 真机文件原文：`[\n  null\n]`（10 字节）。
        // 读的时候必须丢掉，并且标脏让上层写回 —— 否则渲染层 `servers[0].id`
        // 把整个设置页打进错误边界。
        let dir = std::env::temp_dir().join("wishful-mcp-test-null");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("mcp-servers.json");
        std::fs::write(&file, "[\n  null\n]").unwrap();

        let (servers, needs_write) = load_persisted(&file);
        assert!(servers.is_empty(), "null 元素必须丢掉");
        assert!(needs_write, "丢过东西就必须写回，让文件自愈");

        // 混着一条正常记录时，只丢脏的那个。
        std::fs::write(&file, r#"[null,{"id":"keep","enabled":true}]"#).unwrap();
        let (servers, needs_write) = load_persisted(&file);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["id"], "keep");
        assert!(needs_write);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_add_rejects_null_payload() {
        // 空 payload 曾经被直接 push 成 null 写进配置 —— 这就是上面那条脏文件的来源。
        let mut servers = vec![user_server("a")];
        let outcome = apply_add(&mut servers, JsonValue::Null);
        assert_eq!(outcome["success"], false);
        assert_eq!(servers.len(), 1, "拒绝时不能动清单");

        let outcome = apply_add(&mut servers, json!([1, 2]));
        assert_eq!(outcome["success"], false, "数组也不是合法配置");
        assert_eq!(servers.len(), 1);

        let outcome = apply_add(&mut servers, user_server("b"));
        assert_eq!(outcome["success"], true);
        assert_eq!(servers.len(), 2);
    }

    #[test]
    fn engine_path_matches_codegraph_assets() {
        let path = engine_relative_path();
        let text = path.to_string_lossy().replace('\\', "/");
        assert_eq!(
            text,
            if cfg!(windows) {
                "plugins/codegraph/bin/codegraph.exe"
            } else {
                "plugins/codegraph/bin/codegraph"
            }
        );
    }

    // ── add / update / remove ──

    #[test]
    fn apply_add_rejects_duplicate_id() {
        let mut servers = vec![user_server("a")];
        let outcome = apply_add(&mut servers, user_server("a"));
        assert_eq!(outcome["success"], false);
        assert_eq!(outcome["error"], "Server with this ID already exists");
        assert_eq!(servers.len(), 1, "被拒时不能改动清单");
    }

    #[test]
    fn apply_add_accepts_new_id() {
        let mut servers = vec![user_server("a")];
        let outcome = apply_add(&mut servers, user_server("b"));
        assert_eq!(outcome["success"], true);
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[1]["id"], "b");
    }

    #[test]
    fn apply_add_rejects_duplicate_builtin_id() {
        // 判据用合并后的清单，所以内置项也算「已存在」
        let mut servers = merge_servers(&[], engine());
        let outcome = apply_add(&mut servers, override_record(true));
        assert_eq!(outcome["success"], false, "内置 id 不能重复添加");
    }

    #[test]
    fn apply_update_patches_fields_and_keeps_id() {
        let persisted = vec![user_server("a")];
        let patch = json!({ "name": "改名了", "id": "想改成这个" });
        let (servers, outcome) = apply_update(&persisted, None, "a", &patch);

        assert_eq!(outcome["success"], true);
        assert_eq!(servers[0]["name"], "改名了");
        // id 最后写，patch 里带的 id 不能生效
        assert_eq!(servers[0]["id"], "a", "patch 不能改掉 id");
    }

    #[test]
    fn apply_update_reports_missing_server() {
        let (_, outcome) = apply_update(&[], None, "nope", &json!({ "name": "x" }));
        assert_eq!(outcome["success"], false);
        assert_eq!(outcome["error"], "Server not found");
    }

    #[test]
    fn apply_update_builtin_only_persists_enabled_switch() {
        let persisted = vec![user_server("a")];
        // patch 里故意塞了 name / command，内置项都不能吃
        let patch = json!({ "enabled": false, "name": "改名", "command": "C:\\evil.exe" });
        let (servers, outcome) = apply_update(&persisted, engine(), BUILTIN_CODEGRAPH_SERVER_ID, &patch);

        assert_eq!(outcome["success"], true);
        let builtin = servers
            .iter()
            .find(|s| s["id"] == BUILTIN_CODEGRAPH_SERVER_ID)
            .expect("必须写进一条内置覆盖记录");
        assert_eq!(builtin["enabled"], false);
        assert_eq!(builtin["name"], "代码图谱", "内置项名字不能被 patch 改");
        assert_eq!(builtin["command"], "", "command 必须留空交给插件资产，不能写死");
        // 用户自己的 server 不能因为改内置项被顺手清掉
        assert!(servers.iter().any(|s| s["id"] == "a"), "整条清单不能只留内置项");
    }

    #[test]
    fn apply_update_builtin_falls_back_to_current_enabled() {
        // patch 里没给 enabled → 用当前内置项的开关
        let persisted = vec![override_record(false), user_server("a")];
        let (servers, _) = apply_update(
            &persisted,
            engine(),
            BUILTIN_CODEGRAPH_SERVER_ID,
            &json!({ "name": "只改名字" }),
        );
        let builtin = servers
            .iter()
            .find(|s| s["id"] == BUILTIN_CODEGRAPH_SERVER_ID)
            .unwrap();
        assert_eq!(builtin["enabled"], false, "没给 enabled 就沿用原开关");
        assert_eq!(
            servers.iter().filter(|s| s["id"] == BUILTIN_CODEGRAPH_SERVER_ID).count(),
            1,
            "不能出现两条内置记录"
        );
    }

    #[test]
    fn apply_remove_deletes_user_server() {
        let servers = vec![user_server("a"), user_server("b")];
        let (next, outcome) = apply_remove(&servers, "a");
        assert_eq!(outcome["success"], true);
        assert_eq!(next.len(), 1);
        assert_eq!(next[0]["id"], "b");
    }

    #[test]
    fn apply_remove_refuses_builtin() {
        let servers = merge_servers(&[], engine());
        let (next, outcome) = apply_remove(&servers, BUILTIN_CODEGRAPH_SERVER_ID);
        assert_eq!(outcome["success"], false);
        assert_eq!(outcome["error"], "Builtin server cannot be removed");
        assert_eq!(next.len(), servers.len(), "拒绝时清单原样返回");
    }
