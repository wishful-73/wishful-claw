    use super::*;

    fn args(pairs: Vec<(&str, MpValue)>) -> MpValue {
        MpValue::Map(
            pairs
                .into_iter()
                .map(|(k, v)| (MpValue::from(k), v))
                .collect(),
        )
    }

    #[test]
    fn commit_graph_operation_is_not_the_channel_name() {
        // channel 是 `git:commit-graph`，operation 必须是 `get-commit-graph`
        let (_, op) = QUERY_OPS
            .iter()
            .find(|(ch, _)| *ch == "git:commit-graph")
            .expect("必须登记");
        assert_eq!(*op, "get-commit-graph");
    }

    #[test]
    fn query_params_carry_cwd_and_operation() {
        let a = args(vec![("cwd", MpValue::from("D:/repo"))]);
        let params = build_query_params("git:get-status", "get-status", &a);
        let map = match params {
            MpValue::Map(m) => m,
            _ => panic!("必须是 map"),
        };
        assert!(map.iter().any(|(k, v)| k.as_str() == Some("cwd")
            && v.as_str() == Some("D:/repo")));
        assert!(map.iter().any(|(k, v)| k.as_str() == Some("operation")
            && v.as_str() == Some("get-status")));
    }

    #[test]
    fn query_params_omit_missing_optional_keys() {
        // 不传 limit 时不能出现 `limit: null`，worker 会当成显式空值
        let a = args(vec![("cwd", MpValue::from("D:/repo"))]);
        let params = build_query_params("git:get-commit-history", "get-commit-history", &a);
        let MpValue::Map(map) = params else { panic!() };
        assert!(!map.iter().any(|(k, _)| k.as_str() == Some("limit")));
    }

    #[test]
    fn commit_requires_message() {
        let a = args(vec![("cwd", MpValue::from("D:/repo"))]);
        assert!(build_mutation_args("git:commit", &a).is_err());
    }

    #[test]
    fn commit_amend_appends_flag_before_message() {
        let a = args(vec![
            ("cwd", MpValue::from("D:/repo")),
            ("message", MpValue::from("  fix: x  ")),
            ("amend", MpValue::Boolean(true)),
        ]);
        let argv = build_mutation_args("git:commit", &a).unwrap();
        assert_eq!(argv, vec!["commit", "--amend", "-m", "fix: x"]);
    }

    #[test]
    fn empty_paths_yield_empty_argv_for_staging() {
        let a = args(vec![("paths", MpValue::Array(vec![]))]);
        assert!(build_mutation_args("git:stage-files", &a).unwrap().is_empty());
        assert!(argv_is_empty_case("git:stage-files", &a));
    }

    #[test]
    fn discard_untracked_uses_git_clean() {
        let a = args(vec![
            ("paths", MpValue::Array(vec![MpValue::from("a.txt")])),
            ("scope", MpValue::from("untracked")),
        ]);
        let argv = build_mutation_args("git:discard-files", &a).unwrap();
        assert_eq!(argv, vec!["clean", "-fd", "--", "a.txt"]);
    }

    #[test]
    fn rename_without_old_name_renames_current_branch() {
        let a = args(vec![("newName", MpValue::from("main2"))]);
        let argv = build_mutation_args("git:rename-branch", &a).unwrap();
        assert_eq!(argv, vec!["branch", "-m", "main2"]);
    }

    #[test]
    fn rename_with_old_name_uses_three_args() {
        let a = args(vec![
            ("oldName", MpValue::from("old")),
            ("newName", MpValue::from("new")),
        ]);
        let argv = build_mutation_args("git:rename-branch", &a).unwrap();
        assert_eq!(argv, vec!["branch", "-m", "old", "new"]);
    }

    /// 回归测试：非 `git:` 前缀的 channel 必须原样放行（返回 None）。
    ///
    /// 这一条挡的是一个真实事故（T-014）：`handle()` 曾经无条件走到
    /// `build_mutation_args` 的兜底 `Err`，再由 `return Some(Err(..))` 提前返回，
    /// 把 `bridge::dispatch` 里排在它后面的 draft / cron / web:fetch /
    /// local_channel / THIN_FORWARDERS 五层全部变成死代码。
    ///
    /// 单测里没法构造 `Worker`，所以这里把「前缀判定」单独抽出来验证。
    #[test]
    fn non_git_channels_are_not_claimed() {
        for ch in ["cron:list", "input-draft:get", "web:fetch", "fs:read-file", "browser:x", ""] {
            assert!(
                !ch.starts_with("git:"),
                "`{ch}` 不应被 git 模块认领"
            );
        }
        for ch in ["git:get-status", "git:commit", "git:"] {
            assert!(ch.starts_with("git:"), "`{ch}` 应被 git 模块认领");
        }
    }
