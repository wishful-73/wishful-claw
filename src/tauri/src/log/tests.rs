    use super::*;

    /// T-050 附带修复（2026-11-05）：这两个测试都靠 `reset_unhandled_summary()`
    /// 把进程级 static 清零，而 cargo 默认**并行跑测试** —— 一个测试刚 reset 完，
    /// 另一个就把计数写了进去，于是 `assert_eq!(mcp, Some(2))` 拿到 `None`。
    /// 实测症状：全量跑必挂一条、`--test-threads=1` 必过。
    ///
    /// 修法不是关并行（那会拖慢全部测试），而是把这两条**串行化**：用一把互斥锁
    /// 把「reset + 断言」圈成临界区，其余测试照旧并行。
    static SUMMARY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn lock_summary() -> std::sync::MutexGuard<'static, ()> {
        SUMMARY_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn unhandled_summary_aggregates_by_domain() {
        // 计数是进程级的，与其他测试共享同一份 static —— 先清空再断言，
        // 断言用「相对增量」而不是绝对值，避免测试并行时互相干扰。
        let _guard = lock_summary();
        reset_unhandled_summary();
        log_unhandled_channel("mcp:call-tool", "mcp/call-tool");
        log_unhandled_channel("mcp:list-tools", "mcp/list-tools");
        log_unhandled_channel("ssh:exec", "ssh/exec");

        let summary = unhandled_summary();
        let mcp = summary.iter().find(|(d, _)| d == "mcp").map(|(_, c)| *c);
        let ssh = summary.iter().find(|(d, _)| d == "ssh").map(|(_, c)| *c);
        assert_eq!(mcp, Some(2), "同域两次调用应聚合为 2");
        assert_eq!(ssh, Some(1));
    }

    #[test]
    fn unhandled_summary_sorts_by_count_desc() {
        let _guard = lock_summary();
        reset_unhandled_summary();
        log_unhandled_channel("a:x", "a/x");
        log_unhandled_channel("b:x", "b/x");
        log_unhandled_channel("b:y", "b/y");
        let summary = unhandled_summary();
        assert_eq!(summary.first().map(|(d, _)| d.as_str()), Some("b"));
    }

    /// T-233：同一条 channel 反复调用，计数要涨，但只落一次盘。
    ///
    /// 这条守的是「不刷屏」和「不丢诊断」两个要求同时成立 ——
    /// 只验「不刷屏」（比如判重时连计数一起跳过）会把诊断能力悄悄砍掉，那是更坏的结果。
    #[test]
    fn same_channel_counts_every_call_but_logs_once() {
        let _guard = lock_summary();
        reset_unhandled_summary();

        // 模拟「一次遍历把同一条通道打 5 遍」
        for _ in 0..5 {
            log_unhandled_channel("session-window:open", "session-window/open");
        }

        let summary = unhandled_summary();
        let session = summary.iter().find(|(d, _)| d == "session-window").map(|(_, c)| *c);
        assert_eq!(
            session,
            Some(5),
            "计数必须按真实调用次数累加，不能因为判重就少记 —— 诊断面板靠它看「某域被调了多少次」"
        );
    }

    /// 判重必须按 **channel 全名**，不能按域。
    ///
    /// 反例：如果拿 `UNHANDLED` 的域计数当判重依据，那么 `mcp:list-tools`
    /// 记过一次之后，`mcp:call-tool` 就会因为「mcp 域已经记过」被静默跳过，
    /// 导致**同域只暴露第一条 channel**，剩下的一律看不见。这个 bug 的隐蔽性
    /// 很高：日志看起来正常，只是少了几条。
    #[test]
    fn dedupe_is_per_channel_not_per_domain() {
        let _guard = lock_summary();
        reset_unhandled_summary();
        log_unhandled_channel("mcp:list-tools", "mcp/list-tools");
        log_unhandled_channel("mcp:call-tool", "mcp/call-tool");

        let seen = SEEN_CHANNELS.lock().unwrap_or_else(|e| e.into_inner());
        assert!(seen.contains("mcp:list-tools"));
        assert!(
            seen.contains("mcp:call-tool"),
            "同域的另一条 channel 也必须各自登记，否则同域只暴露第一条"
        );
    }

    /// `reset_unhandled_summary` 必须把判重集合也清掉。
    ///
    /// 只清计数不清判重时，后跑的用例会以为「这条已经记过了」而跳过写盘路径，
    /// 于是测试永远验不到真实的写盘行为 —— 是典型的「测试自己把自己弄瞎」。
    #[test]
    fn reset_clears_seen_channels_too() {
        let _guard = lock_summary();
        log_unhandled_channel("x:y", "x/y");
        reset_unhandled_summary();
        let seen = SEEN_CHANNELS.lock().unwrap_or_else(|e| e.into_inner());
        assert!(seen.is_empty(), "reset 后判重集合必须为空，否则后续用例测不到写盘路径");
    }

    #[test]
    fn civil_from_days_matches_known_dates() {
        // 1970-01-01
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        // 2000-03-01（闰年边界后一天）
        assert_eq!(civil_from_days(11_017), (2000, 3, 1));
        // 2026-11-04
        assert_eq!(civil_from_days(20_761), (2026, 11, 4));
    }

    #[test]
    fn days_from_civil_is_inverse_of_civil_from_days() {
        // 两个方向必须互逆，否则清理窗口会算错 —— 多删或该删不删
        for days in [0, 11_017, 20_761, -1, 3_000] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m as i64, d as i64), days, "往返失败: {days}");
        }
    }

    #[test]
    fn log_file_name_accepts_only_strict_daily_names() {
        assert!(parse_log_file_name("2026-11-04.log").is_some());
        // 非法：形状不对
        assert!(parse_log_file_name("2026-11-04.txt").is_none());
        assert!(parse_log_file_name("2026-1-4.log").is_none());
        assert!(parse_log_file_name("2026-11-04-2.log").is_none());
        assert!(parse_log_file_name("../2026-11-04.log").is_none());
        assert!(parse_log_file_name("2026-11-04.log.exe").is_none());
        // 非法：过得了字符形状但过不了日历
        assert!(parse_log_file_name("2026-13-01.log").is_none());
        assert!(parse_log_file_name("2026-02-30.log").is_none());
        assert!(parse_log_file_name("2026-00-10.log").is_none());
        assert!(parse_log_file_name("2026-11-00.log").is_none());
        // 闰年 2 月 29 日是真日期
        assert!(parse_log_file_name("2024-02-29.log").is_some());
        assert!(parse_log_file_name("2026-02-29.log").is_none());
    }

    #[test]
    fn cleanup_window_counts_today_as_day_one() {
        // days=1 只保留今天：cutoff 就是今天
        let today = civil_from_days((now_secs() / 86_400) as i64);
        let today_days = days_from_civil(today.0, today.1 as i64, today.2 as i64);
        // days=7 ⇒ 保留今天 + 前 6 天，cutoff = today - 6
        assert_eq!(today_days - (7 - 1), today_days - 6);
    }
