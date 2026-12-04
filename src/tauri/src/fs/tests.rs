    use super::*;
    use serde_json::json;

    use super::args::arg_path;
    use super::basic::{read_file, stat_path};
    use super::document::civil_from_unix;
    use super::search::{glob_to_regex, search_files};
    use super::watch::watcher_key;

    #[test]
    fn glob_star_does_not_cross_directories() {
        let re = glob_to_regex("*.rs").unwrap();
        assert!(re.is_match("main.rs"));
        assert!(!re.is_match("src/main.rs"));
    }

    #[test]
    fn glob_double_star_crosses_directories() {
        let re = glob_to_regex("src/**/*.rs").unwrap();
        assert!(re.is_match("src/a/b/main.rs"));
    }

    #[test]
    fn glob_question_mark_is_single_char() {
        let re = glob_to_regex("a?c").unwrap();
        assert!(re.is_match("abc"));
        assert!(!re.is_match("abbc"));
    }

    #[test]
    fn civil_from_unix_matches_known_dates() {
        // 2026-11-04 00:00:00 UTC = 1793750400
        assert_eq!(civil_from_unix(1_793_750_400), (2026, 11, 4));
        // 1970-01-01
        assert_eq!(civil_from_unix(0), (1970, 1, 1));
    }

    #[test]
    fn arg_path_accepts_bare_string_and_map() {
        let bare = MpValue::String("D:/a.txt".into());
        assert_eq!(arg_path(&bare).as_deref(), Some("D:/a.txt"));
        let map = MpValue::Map(vec![(
            MpValue::from("path"),
            MpValue::from("D:/b.txt"),
        )]);
        assert_eq!(arg_path(&map).as_deref(), Some("D:/b.txt"));
    }

    #[test]
    fn stat_path_missing_returns_null() {
        let args = MpValue::Map(vec![(
            MpValue::from("path"),
            MpValue::from("D:/definitely-not-here-98765"),
        )]);
        assert_eq!(stat_path(&args), json!(null));
    }

    #[test]
    fn read_file_missing_returns_empty_string() {
        let args = MpValue::Map(vec![(
            MpValue::from("path"),
            MpValue::from("D:/definitely-not-here-98765"),
        )]);
        assert_eq!(read_file(&args, ""), json!(""));
    }

    #[test]
    fn watcher_key_includes_recursive_flag() {
        assert_ne!(watcher_key("D:/a", true), watcher_key("D:/a", false));
    }

    /// T-577：搜索的预算必须是**命中数**，不是「访问过的条目数」。
    ///
    /// 复刻老大那台现场：目标文件排在很后面（字母序靠前的子树先被走完），
    /// 中间塞足够多条目把旧的 200 条预算吃干 —— 旧实现会一条都命中不到。
    ///
    /// 为什么不用真实仓库构造：那是把「我这台机器上恰好有 773 个条目排在前面」
    /// 当成判据，换台机器就不成立（记忆 #61：判据要落在病灶上）。这里直接构造
    /// 「前面有一堆条目」这个病灶本身。
    #[test]
    fn search_files_budget_counts_hits_not_visited_entries() {
        let root = std::env::temp_dir().join(format!("wc-t577-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);

        // 300 个字母序靠前的文件，全部不含 query。
        let filler = root.join("aaa-filler");
        std::fs::create_dir_all(&filler).unwrap();
        for i in 0..300 {
            std::fs::write(filler.join(format!("noise-{i:03}.txt")), b"x").unwrap();
        }

        // 目标埋在更靠后的一层，文件名是中文（老大报的就是中文搜不出来）。
        let deep = root.join("zzz-deep").join("nested");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("真机核对表.md"), b"x").unwrap();

        let args = MpValue::Map(vec![
            (MpValue::from("path"), MpValue::from(root.to_string_lossy().to_string())),
            (MpValue::from("query"), MpValue::from("真机核对表")),
        ]);
        let result = search_files(&args).unwrap();
        let hits = result.as_array().cloned().unwrap_or_default();

        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(
            hits.len(),
            1,
            "深层的中文文件名必须能搜到 —— 预算若按访问条目数算，它排在 300 个噪音之后，永远走不到"
        );
        assert!(
            hits[0]["path"].as_str().unwrap_or_default().contains("真机核对表"),
            "命中的必须是那个文件本身"
        );
    }

    /// T-577：调用方传的 `limit` 要被读到（前端两个调用点分别传 100 与 20）。
    ///
    /// 旧实现硬编码 200，`limit` 从头到尾没人读 —— 输入框那个下拉每次白跑 10 倍。
    #[test]
    fn search_files_honours_the_callers_limit() {
        let root = std::env::temp_dir().join(format!("wc-t577-limit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        for i in 0..30 {
            std::fs::write(root.join(format!("hit-{i:02}.txt")), b"x").unwrap();
        }

        let args = MpValue::Map(vec![
            (MpValue::from("path"), MpValue::from(root.to_string_lossy().to_string())),
            (MpValue::from("query"), MpValue::from("hit-")),
            (MpValue::from("limit"), MpValue::from(5i64)),
        ]);
        let result = search_files(&args).unwrap();
        let hits = result.as_array().cloned().unwrap_or_default();

        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(hits.len(), 5, "调用方要 5 条就回 5 条");
    }
