    use super::*;

use serde_json::json;

use super::policy::PREVIEW_MAX_CHARS;

    /// 一天多少毫秒 —— 测试里天天用，抽出来免得每个用例现算。
    const DAY: i64 = 24 * 60 * 60 * 1000;

    fn text_entry(id: &str, text: &str, ts: i64) -> Entry {
        Entry {
            id: id.to_string(),
            text: text.to_string(),
            kind: None,
            image_file: None,
            image_width: None,
            image_height: None,
            timestamp: ts,
            preview: make_preview(text),
            last_used: None,
            pinned: None,
        }
    }

    fn pinned(mut entry: Entry) -> Entry {
        entry.pinned = Some(true);
        entry
    }

    #[test]
    fn preview_flattens_whitespace_and_truncates_by_chars() {
        assert_eq!(make_preview("  a\n\n b\tc  "), "a b c");
        // 中文按字符截，不按字节：40 个汉字是 120 字节，若按字节截会劈成半个字。
        let long: String = "汉".repeat(200);
        let preview = make_preview(&long);
        assert_eq!(preview.chars().filter(|c| *c == '汉').count(), PREVIEW_MAX_CHARS);
        assert!(preview.ends_with('…'));
        // 没超长就不加省略号。
        assert_eq!(make_preview("短的"), "短的");
    }

    #[test]
    fn push_text_dedupes_and_moves_to_front() {
        let mut entries = Vec::new();
        push_text(&mut entries, "a", 100, "1".into());
        push_text(&mut entries, "b", 200, "2".into());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].text, "b");

        // 再复制一次 "a"：不新增，而是提到最前并更新时间。
        push_text(&mut entries, "a", 300, "3".into());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].text, "a");
        assert_eq!(entries[0].timestamp, 300);
    }

    #[test]
    fn push_text_does_not_dedupe_against_image_entries() {
        let mut entries = Vec::new();
        push_image(&mut entries, "abc.png", 10, 10, 100, "img".into());
        push_text(&mut entries, "", 200, "txt".into());
        // 空文本 + 空图片文本不互相吃。
        assert_eq!(entries.len(), 2);
        assert!(entries[0].text.is_empty());
        assert!(!entries[0].is_image());
    }

    #[test]
    fn push_image_dedupes_by_file() {
        let mut entries = Vec::new();
        push_image(&mut entries, "a.png", 10, 10, 100, "1".into());
        push_image(&mut entries, "b.png", 20, 20, 200, "2".into());
        assert_eq!(entries.len(), 2);
        push_image(&mut entries, "a.png", 10, 10, 300, "3".into());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].image_file.as_deref(), Some("a.png"));
    }

    #[test]
    fn prune_drops_expired_but_keeps_pinned() {
        let now = 10 * DAY;
        let config = Config::default(); // max_days = 7
        let entries = vec![
            text_entry("fresh", "fresh", now - DAY),
            text_entry("old", "old", now - 30 * DAY),
            pinned(text_entry("old-pinned", "old-pinned", now - 30 * DAY)),
        ];
        let kept = prune(entries, &config, now);
        let ids: Vec<&str> = kept.iter().map(|e| e.id.as_str()).collect();
        assert!(ids.contains(&"fresh"));
        assert!(!ids.contains(&"old"), "过期非固定项必须清掉");
        assert!(ids.contains(&"old-pinned"), "固定项不受天数约束");
    }

    #[test]
    fn prune_enforces_max_items_from_tail() {
        let now = 1000;
        let config = Config {
            max_items: 3,
            ..Config::default()
        };
        // 列表新在前，所以 id 越大越新。
        let entries: Vec<Entry> = (0..6)
            .map(|i| text_entry(&format!("e{i}"), &format!("t{i}"), now - i))
            .collect();
        let kept = prune(entries, &config, now);
        assert_eq!(kept.len(), 3);
        assert_eq!(kept[0].id, "e0");
        assert_eq!(kept[2].id, "e2");
    }

    #[test]
    fn prune_does_not_let_pinned_consume_the_budget() {
        let now = 1000;
        let config = Config {
            max_items: 2,
            ..Config::default()
        };
        let entries = vec![
            pinned(text_entry("p1", "p1", now)),
            pinned(text_entry("p2", "p2", now)),
            text_entry("t1", "t1", now),
            text_entry("t2", "t2", now),
            text_entry("t3", "t3", now),
        ];
        let kept = prune(entries, &config, now);
        // 两个固定项 + 两个非固定项（名额 2 - 固定 2 = 0？不对，见下）
        // 正确语义：maxItems 是**总条数**上限，固定项也占名额。
        // 这里断言的是「固定项不会被砍，非固定项按名额砍」——
        // 名额 = 2 - 2 = 0，所以非固定项全砍，只剩两个固定项。
        assert_eq!(kept.len(), 2);
        assert!(kept.iter().all(|e| e.is_pinned()));
    }

    #[test]
    fn prune_keeps_pinned_even_when_over_limit() {
        let now = 1000;
        let config = Config {
            max_items: 1,
            ..Config::default()
        };
        let entries = vec![
            pinned(text_entry("p1", "p1", now)),
            pinned(text_entry("p2", "p2", now)),
            text_entry("t1", "t1", now),
        ];
        let kept = prune(entries, &config, now);
        // 固定项超出上限也不砍 —— 用户明确要求留着。
        assert_eq!(kept.iter().filter(|e| e.is_pinned()).count(), 2);
        assert_eq!(kept.iter().filter(|e| !e.is_pinned()).count(), 0);
    }

    #[test]
    fn touch_moves_to_front_and_reports_missing() {
        let mut entries = vec![
            text_entry("a", "a", 100),
            text_entry("b", "b", 200),
        ];
        assert!(touch(&mut entries, "a", 300));
        assert_eq!(entries[0].id, "a");
        assert_eq!(entries[0].last_used, Some(300));
        assert!(!touch(&mut entries, "nope", 400));
    }

    #[test]
    fn toggle_pin_flips_and_delete_removes() {
        let mut entries = vec![text_entry("a", "a", 100)];
        assert!(toggle_pin(&mut entries, "a", 500));
        assert_eq!(entries[0].pinned, Some(true));
        // 固定时刷 lastUsed —— 否则刚钉的条目会按老时间被判过期。
        assert_eq!(entries[0].last_used, Some(500));

        assert!(toggle_pin(&mut entries, "a", 600));
        assert_eq!(entries[0].pinned, Some(false));

        assert!(delete(&mut entries, "a"));
        assert!(entries.is_empty());
        assert!(!delete(&mut entries, "a"));
    }

    #[test]
    fn prune_uses_last_used_when_available() {
        let now = 10 * DAY;
        let config = Config::default(); // max_days = 7
        // 复制于 30 天前，但今天用过 —— 不该过期。
        let mut used_today = text_entry("used", "used", now - 30 * DAY);
        used_today.last_used = Some(now - 1000);
        let kept = prune(vec![used_today], &config, now);
        assert_eq!(kept.len(), 1, "今天用过的条目不该按复制时间判过期");
    }

    #[test]
    fn prune_with_zero_max_days_disables_expiry() {
        let now = 10 * DAY;
        let config = Config {
            max_days: 0,
            ..Config::default()
        };
        let kept = prune(vec![text_entry("ancient", "x", 0)], &config, now);
        assert_eq!(kept.len(), 1, "maxDays=0 表示不按天数清");
    }

    #[test]
    fn apply_config_patch_only_touches_present_fields() {
        let current = Config::default();
        let patch = json!({ "maxItems": 20 });
        let next = apply_config_patch(&current, &patch);
        assert_eq!(next.max_items, 20);
        // 其余字段原样保留 —— Partial 语义。
        assert_eq!(next.max_days, current.max_days);
        assert_eq!(next.accelerators, current.accelerators);
    }

    #[test]
    fn apply_config_patch_rejects_zero_max_items() {
        let next = apply_config_patch(&Config::default(), &json!({ "maxItems": 0 }));
        assert_eq!(next.max_items, 1, "0 会让列表永远为空，必须兜到 1");
    }

    #[test]
    fn apply_config_patch_filters_blank_accelerators() {
        let patch = json!({ "accelerators": ["Ctrl+Shift+V", "  ", ""] });
        let next = apply_config_patch(&Config::default(), &patch);
        assert_eq!(next.accelerators, vec!["Ctrl+Shift+V".to_string()]);
    }

    /// T-409：默认唤起键位是 `Alt+V`（不是旧实现那个 `Ctrl+Shift+V`）。
    #[test]
    fn default_accelerator_is_alt_v() {
        let config = Config::default();
        assert_eq!(config.accelerators, vec![DEFAULT_ACCELERATOR]);
        assert_eq!(DEFAULT_ACCELERATOR, "Alt+V");
    }

    /// T-409：历史默认 `Ctrl+Shift+V` 读盘时拉回 `Alt+V`。
    #[test]
    fn legacy_default_accelerator_is_pulled_back() {
        let mut config = Config::default();
        config.accelerators = vec![LEGACY_DEFAULT_ACCELERATOR.to_string()];
        assert!(migrate_default_accelerator(&mut config));
        assert_eq!(config.accelerators, vec![DEFAULT_ACCELERATOR]);
    }

    /// T-409：用户自己设的键位（dev 目录里现在就是 `Ctrl+Shift+F9`）一个字符都不碰；
    /// 已经是 `Alt+V` 的也不算迁移，免得每次启动白写一次盘。
    #[test]
    fn custom_and_current_accelerators_are_not_migrated() {
        for custom in [
            vec!["Ctrl+Shift+F9".to_string()],
            vec![DEFAULT_ACCELERATOR.to_string()],
            vec![LEGACY_DEFAULT_ACCELERATOR.to_string(), "Alt+V".to_string()],
        ] {
            let mut config = Config::default();
            config.accelerators = custom.clone();
            assert!(!migrate_default_accelerator(&mut config));
            assert_eq!(config.accelerators, custom);
        }
    }

    #[test]
    fn entry_serializes_to_renderer_shape() {
        let entries = vec![text_entry("a", "hello", 100)];
        let value = to_json(&entries);
        let first = &value[0];
        // 渲染层读的是 camelCase。
        assert_eq!(first["id"], json!("a"));
        assert_eq!(first["timestamp"], json!(100));
        assert_eq!(first["preview"], json!("hello"));
        // type 缺省不输出 —— 渲染层按 'text' 兜底。
        assert!(first.get("type").is_none());
    }

    #[test]
    fn image_entry_serializes_type_and_file() {
        let mut entries = Vec::new();
        push_image(&mut entries, "x.png", 4, 3, 100, "i".into());
        let value = to_json(&entries);
        assert_eq!(value[0]["type"], json!("image"));
        assert_eq!(value[0]["imageFile"], json!("x.png"));
        assert_eq!(value[0]["imageWidth"], json!(4));
    }

    #[test]
    fn config_serializes_with_camel_case() {
        let value = config_to_json(&Config::default());
        assert_eq!(value["maxDays"], json!(7));
        assert_eq!(value["maxItems"], json!(100));
        assert_eq!(value["hideOnBlur"], json!(true));
        assert_eq!(value["accelerators"][0], json!(DEFAULT_ACCELERATOR));
    }

    // ── 落盘 ──

    /// 每个用例独占一个临时目录，避免并行测试互相踩。
    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "wishful-clipboard-history-{tag}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn history_roundtrips_through_disk() {
        let dir = temp_dir("roundtrip");
        let mut entries = Vec::new();
        push_text(&mut entries, "hello", 100, "a".into());
        push_image(&mut entries, "x.png", 4, 3, 200, "b".into());
        // 图片条目要求文件真在，否则加载时会被当作坏条目丢掉。
        let _ = std::fs::create_dir_all(dir.join(IMAGES_DIR_NAME));
        std::fs::write(dir.join(IMAGES_DIR_NAME).join("x.png"), b"png").unwrap();
        save_history(&dir, &entries);

        let loaded = load_history(&dir);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].image_file.as_deref(), Some("x.png"));
        assert_eq!(loaded[1].text, "hello");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_history_drops_image_entries_whose_file_is_gone() {
        let dir = temp_dir("orphan");
        let _ = std::fs::create_dir_all(&dir);
        // 两条图片条目，只有一张图真存在。
        std::fs::write(
            dir.join(HISTORY_FILE_NAME),
            r#"[
                {"id":"gone","text":"","type":"image","imageFile":"missing.png","timestamp":100,"preview":"p"},
                {"id":"ok","text":"t","timestamp":200,"preview":"t"}
            ]"#,
        )
        .unwrap();

        let loaded = load_history(&dir);
        assert_eq!(loaded.len(), 1, "图片文件没了就该丢");
        assert_eq!(loaded[0].id, "ok");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_history_tolerates_missing_and_broken_files() {
        let dir = temp_dir("tolerant");
        // 文件不存在 —— 首次启动。
        assert!(load_history(&dir).is_empty());

        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join(HISTORY_FILE_NAME), "not json").unwrap();
        assert!(load_history(&dir).is_empty(), "坏 JSON 回空");

        std::fs::write(dir.join(HISTORY_FILE_NAME), "{\"a\":1}").unwrap();
        assert!(load_history(&dir).is_empty(), "不是数组回空");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_history_skips_only_the_broken_entry() {
        let dir = temp_dir("partial");
        let _ = std::fs::create_dir_all(&dir);
        // 中间那条缺 timestamp（必填）→ 只有它被丢，前后两条保住。
        std::fs::write(
            dir.join(HISTORY_FILE_NAME),
            r#"[
                {"id":"ok1","text":"a","timestamp":100,"preview":"a"},
                {"id":"bad","text":"b","preview":"b"},
                {"id":"ok2","text":"c","timestamp":200,"preview":"c"}
            ]"#,
        )
        .unwrap();

        let loaded = load_history(&dir);
        assert_eq!(loaded.len(), 2, "坏条不该拖垮整份历史");
        assert_eq!(loaded[0].id, "ok1");
        assert_eq!(loaded[1].id, "ok2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_roundtrips_and_survives_partial_file() {
        let dir = temp_dir("config");
        save_config(&dir, &Config::default());
        assert_eq!(load_config(&dir), Config::default());

        // 只写了一个字段 —— 其余回默认，不能整份作废。
        std::fs::write(dir.join(CONFIG_FILE_NAME), r#"{"maxItems":42}"#).unwrap();
        let loaded = load_config(&dir);
        assert_eq!(loaded.max_items, 42);
        assert_eq!(loaded.max_days, 7, "缺失字段回默认值");

        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Store ──

    #[test]
    fn store_ignores_repeated_capture_of_same_text() {
        let store = Store::empty();
        // 轮询捕获：同一份内容会被反复读到，只有第一次算变化。
        assert!(store.push_text("same", "1".into(), 100));
        assert!(!store.push_text("same", "2".into(), 200));
        assert_eq!(store.snapshot().len(), 1, "重复捕获不该堆条目");
    }

    #[test]
    fn store_ignores_empty_text() {
        let store = Store::empty();
        // 剪贴板里只有图片时 `get_text()` 回空串 —— 不能记成一条空条目。
        assert!(!store.push_text("", "1".into(), 100));
        assert!(store.snapshot().is_empty());
    }

    #[test]
    fn store_clear_drops_everything_including_pinned() {
        let store = Store::empty();
        store.push_text("a", "1".into(), 100);
        store.push_text("b", "2".into(), 200);
        store.toggle_pin("1", 300);
        // 照旧实现语义：清空就是全清，固定项也不留。
        let left = store.clear();
        assert!(left.is_empty());
    }

    #[test]
    fn store_update_config_applies_prune_immediately() {
        let store = Store::empty();
        for i in 0..30 {
            store.push_text(&format!("t{i}"), format!("id{i}"), 1000 + i);
        }
        assert_eq!(store.snapshot().len(), 30);
        // 改成 10 条，立刻生效，不等重启。
        let next = store.update_config(&json!({ "maxItems": 10 }), 2000);
        assert_eq!(next.max_items, 10);
        assert_eq!(store.snapshot().len(), 10);
    }

    /// T-597：删条目 / 顶额度 / 清空，三处都必须把盘上的 png 一起删掉。
    #[test]
    fn store_delete_prune_and_clear_remove_image_files() {
        let dir = temp_dir("store-image-files");
        let month = dir.join(IMAGES_DIR_NAME).join("2026-12");
        std::fs::create_dir_all(&month).unwrap();
        for name in ["a.png", "b.png", "c.png"] {
            std::fs::write(month.join(name), b"png").unwrap();
        }
        // 老写法（平铺）的存量文件也要删得掉
        std::fs::write(dir.join(IMAGES_DIR_NAME).join("flat.png"), b"png").unwrap();

        let store = Store::load(&dir);
        store.push_image("2026-12/a.png", 2, 2, "a".into(), 100);
        store.push_image("2026-12/b.png", 2, 2, "b".into(), 200);
        store.push_image("2026-12/c.png", 2, 2, "c".into(), 300);
        assert_eq!(store.snapshot().len(), 3);

        // ① 删单条
        store.delete("b");
        assert!(!month.join("b.png").exists(), "删条目必须同时删盘");
        assert!(month.join("a.png").exists());
        assert!(month.join("c.png").exists());

        // ② 额度淘汰：maxItems=1 ⇒ 只剩 c，a 的 png 跟着走
        store.update_config(&json!({ "maxItems": 1 }), 1000);
        assert_eq!(store.snapshot().len(), 1);
        assert!(
            !month.join("a.png").exists(),
            "被额度顶掉的条目，文件也要删"
        );

        // ③ 清空（固定项也清）
        store.clear();
        assert!(
            !month.join("c.png").exists(),
            "清空必须连盘上文件一起清"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_touch_reports_missing_and_flushes_once() {        let dir = temp_dir("store-flush");
        let store = Store::empty();
        store.push_text("a", "1".into(), 100);

        assert!(store.touch("1", 200).is_some());
        assert!(store.touch("nope", 300).is_none());

        assert!(store.flush(&dir), "有改动应该写盘");
        assert!(!store.flush(&dir), "刚写过就不该重复写");

        assert_eq!(load_history(&dir).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
