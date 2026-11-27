    use super::*;
    use serde_json::json;

    use super::args::arg_path;
    use super::basic::{read_file, stat_path};
    use super::document::civil_from_unix;
    use super::search::glob_to_regex;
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
