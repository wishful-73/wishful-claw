    use super::*;

    /// 每条测试一个独立目录（文件名带进程号 + 序号，避免并行撞车）。
    fn temp_dir() -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static SEQ: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "wishful-launcher-config-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// `Partial` 语义：没传的字段原样保留。
    #[test]
    fn patch_only_touches_present_fields() {
        let current = Config {
            enabled: false,
            accelerators: vec!["Ctrl+Alt+L".into()],
            ..Config::default()
        };
        let next = apply_patch(&current, &json!({ "enabled": true }));
        assert!(next.enabled);
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+L"]);
    }

    /// **空数组回落默认值** —— 与主窗口配置相反，这是旧实现 `loadConfig:55` 的口径。
    #[test]
    fn empty_accelerators_fall_back_to_default() {
        let next = apply_patch(&Config::default(), &json!({ "accelerators": [] }));
        assert_eq!(next.accelerators, vec!["Alt+Space"]);
    }

    /// 去重 + 去空白。
    #[test]
    fn accelerators_are_deduped_and_trimmed() {
        let next = apply_patch(
            &Config::default(),
            &json!({ "accelerators": [" Ctrl+Alt+L ", "Ctrl+Alt+L", "  ", "Alt+Q"] }),
        );
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+L", "Alt+Q"]);
    }

    /// 类型不对的值直接忽略，不能当成空数组去回落默认 —— 否则一次脏数据
    /// 就把用户的键位重置了。
    #[test]
    fn wrong_typed_patch_is_ignored() {
        let current = Config {
            accelerators: vec!["Ctrl+Alt+L".into()],
            ..Config::default()
        };
        let next = apply_patch(&current, &json!({ "accelerators": "Ctrl+Alt+L" }));
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+L"]);
    }

    /// T-176 的四个槽位必须能原样存取 —— 漏掉任何一个都会把用户手选的路径清空。
    #[test]
    fn everything_slots_roundtrip() {
        let next = apply_patch(
            &Config::default(),
            &json!({
                "everythingExePath": "C:\\Tools\\Everything.exe",
                "everythingExePathAuto": true,
                "esExePath": "C:\\Tools\\es.exe",
                "esExePathAuto": false,
            }),
        );
        assert_eq!(next.everything_exe_path, "C:\\Tools\\Everything.exe");
        assert!(next.everything_exe_path_auto);
        assert_eq!(next.es_exe_path, "C:\\Tools\\es.exe");
        assert!(!next.es_exe_path_auto);

        let value = config_to_json(&next);
        assert_eq!(value["everythingExePath"], "C:\\Tools\\Everything.exe");
        assert_eq!(value["esExePath"], "C:\\Tools\\es.exe");
    }

    /// 启动历史：同 path 去重 + 置顶 + 截断。
    #[test]
    fn history_dedupes_and_leads() {
        let mut history = vec![
            CustomApp { name: "A".into(), path: "a.exe".into() },
            CustomApp { name: "B".into(), path: "b.exe".into() },
        ];
        record_launch(&mut history, CustomApp { name: "B".into(), path: "b.exe".into() });
        assert_eq!(history[0].path, "b.exe");
        assert_eq!(history.len(), 2);
    }

    /// 上限 30 条，超出砍尾不是砍头 —— 刚用过的那条必须在。
    #[test]
    fn history_is_truncated() {
        let mut history: Vec<CustomApp> = (0..HISTORY_LIMIT)
            .map(|i| CustomApp { name: format!("app{i}"), path: format!("app{i}.exe") })
            .collect();
        record_launch(&mut history, CustomApp { name: "new".into(), path: "new.exe".into() });
        assert_eq!(history.len(), HISTORY_LIMIT);
        assert_eq!(history[0].path, "new.exe");
        assert_eq!(history.last().unwrap().path, format!("app{}.exe", HISTORY_LIMIT - 2));
    }

    /// BOM 必须剥掉 —— 否则 PowerShell/记事本改过的配置整份静默失效（T-083）。
    #[test]
    fn bom_is_stripped() {
        let config = crop_bom_then_parse("\u{feff}{\"enabled\": false}");
        assert!(!config.enabled);
    }

    /// 默认值：开、`Alt+Space`、无自定义应用与历史。
    #[test]
    fn defaults_are_ready_to_use() {
        let config = Config::default();
        assert!(config.enabled);
        assert_eq!(config.accelerators, vec![DEFAULT_ACCELERATOR]);
        assert_eq!(DEFAULT_ACCELERATOR, "Alt+Space");
        assert!(config.custom_apps.is_empty());
        assert!(config.launch_history.is_empty());
    }

    /// T-409：T-197 写下的两个错开默认值，读盘时拉回 `Alt+Space`。
    #[test]
    fn legacy_defaults_are_pulled_back() {
        for legacy in [LEGACY_DEV_ACCELERATOR, LEGACY_PROD_ACCELERATOR] {
            let mut config = Config::default();
            config.accelerators = vec![legacy.to_string()];
            assert!(migrate_default_accelerator(&mut config));
            assert_eq!(config.accelerators, vec![DEFAULT_ACCELERATOR]);
        }
    }

    /// T-409：已经是 `Alt+Space` 的不算迁移（否则每次启动都白写一次盘）。
    #[test]
    fn current_default_is_not_migrated_again() {
        let mut config = Config::default();
        assert!(!migrate_default_accelerator(&mut config));
        assert_eq!(config.accelerators, vec![DEFAULT_ACCELERATOR]);
    }

    /// T-197 的「三个实例互不打架」不再成立（T-409 主动换回来的）—— 这条留着说明
    /// 差异是**故意的**，免得以后有人看见两个常量相等又把它「修」回错开。
    #[test]
    fn legacy_defaults_are_documented_not_active() {
        let legacy = [LEGACY_DEV_ACCELERATOR, LEGACY_PROD_ACCELERATOR];
        for value in legacy {
            assert_ne!(value, DEFAULT_ACCELERATOR);
        }
        assert_ne!(LEGACY_DEV_ACCELERATOR, LEGACY_PROD_ACCELERATOR);
    }

    /// T-197/T-409：用户自己改过的键位不迁移 —— 这条比上面几条都重要，
    /// 迁移逻辑误伤用户配置的代价远大于「多一次注册失败」。
    #[test]
    fn customized_accelerator_is_never_migrated() {
        for custom in [
            vec!["Ctrl+Alt+L".to_string()],
            vec!["Alt+Space".to_string(), "Ctrl+K".to_string()],
            vec!["Ctrl+Shift+F9".to_string()],
        ] {
            let mut config = Config::default();
            config.accelerators = custom.clone();
            assert!(!migrate_default_accelerator(&mut config));
            assert_eq!(config.accelerators, custom);
        }
    }

    /// T-197 撞出来的既存 bug 的回归：`load_config` 走 `apply_patch`，
    /// 而 `apply_patch` 一度只认 6 个字段 —— 读盘时 `customApps` / `launchHistory` /
    /// `fileSearch*` 全变默认值。`Store::load` 一旦写盘（本需求的键位迁移），
    /// 用户的启动历史就被抹掉了（真机上 4 条历史归零）。
    ///
    /// 这条钉的是规约：**`Config` 的每一个字段都必须能经 `load` 原样回来**。
    /// 以后加字段忘了同步 `apply_patch`，这里会红 —— 不靠人记。
    #[test]
    fn every_field_round_trips_through_load() {
        let dir = temp_dir();
        let original = Config {
            enabled: false,
            accelerators: vec!["Ctrl+Alt+L".to_string()],
            custom_apps: vec![CustomApp {
                name: "记事本".to_string(),
                path: r"C:\Windows\notepad.lnk".to_string(),
            }],
            launch_history: vec![
                CustomApp {
                    name: "Chrome".to_string(),
                    path: r"C:\b.lnk".to_string(),
                },
                CustomApp {
                    name: "微信".to_string(),
                    path: r"C:\c.lnk".to_string(),
                },
            ],
            everything_exe_path: r"D:\everything.exe".to_string(),
            everything_exe_path_auto: true,
            es_exe_path: r"D:\es.exe".to_string(),
            es_exe_path_auto: true,
            file_search_width: 1234.0,
            file_search_height: 567.0,
        };
        save_config(&dir, &original);
        let loaded = load_config(&dir);
        assert_eq!(loaded, original, "整份配置必须经 load 原样回来");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 元素级容错：坏了一条不该牵连整个数组。
    ///
    /// 用户手改配置漏了 `path`，那条丢掉，其余照常 —— 不能因为一条残记录
    /// 把 30 条启动历史全清空（那正是上面那条 bug 的放大版）。
    #[test]
    fn malformed_history_entry_is_dropped_individually() {
        let config = crop_bom_then_parse(
            r#"{
                "launchHistory": [
                    { "name": "好的一条", "path": "C:\\a.lnk" },
                    { "name": "缺 path" },
                    { "path": "C:\\b.lnk" },
                    { "name": "另一条好的", "path": "C:\\c.lnk" }
                ]
            }"#,
        );
        assert_eq!(config.launch_history.len(), 2);
        assert_eq!(config.launch_history[0].name, "好的一条");
        assert_eq!(config.launch_history[1].name, "另一条好的");
    }

    /// `launchHistory` 不是数组时不动原值 —— 保住 `current` 里的历史。
    #[test]
    fn non_array_history_keeps_current_value() {
        let current = Config {
            launch_history: vec![CustomApp {
                name: "保留".to_string(),
                path: r"C:\keep.lnk".to_string(),
            }],
            ..Config::default()
        };
        let next = apply_patch(&current, &json!({ "launchHistory": "坏了" }));
        assert_eq!(next.launch_history, current.launch_history);
    }
