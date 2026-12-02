    use super::level::{
        apply_level_from_settings, level_from_settings, min_level, set_min_level, LEVEL_PINNED,
        MIN_LEVEL,
    };
    use super::*;
    use std::sync::atomic::Ordering;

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

    /// 清理窗口真跑一遍：`days=7` 保留今天 + 前 6 天，第 8 天的文件被删。
    ///
    /// T-556：口径改成**本地日期**后，这条才有意义 —— 以前只是同义反复地
    /// 验一遍算术，分文件与清理各算一套 UTC。
    #[test]
    fn cleanup_window_counts_today_as_day_one() {
        let dir = temp_dir("cleanup");
        let logs = dir.join("logs");
        std::fs::create_dir_all(&logs).unwrap();

        let today = local_today_days();
        let mut kept: Vec<String> = Vec::new();
        for offset in 0..8 {
            let (y, m, d) = civil_from_days(today - offset);
            let name = format!("{y:04}-{m:02}-{d:02}.log");
            std::fs::write(logs.join(&name), "x\n").unwrap();
            if offset < 7 {
                kept.push(name);
            }
        }
        let (old_y, old_m, old_d) = civil_from_days(today - 7);
        let oldest = format!("{old_y:04}-{old_m:02}-{old_d:02}.log");

        let result = cleanup_old_log_files(&dir, 7);
        assert_eq!(result["deletedCount"], 1);
        assert_eq!(result["deletedNames"][0], oldest.as_str());
        assert!(!logs.join(&oldest).exists(), "窗口外的那份必须真的删掉");
        for name in kept {
            assert!(logs.join(&name).exists(), "窗口内的 {name} 不能误删");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    // ─────────────── T-381：日志等级 ───────────────

    /// 等级是进程级 static，而 cargo 默认并行 —— 与 `SUMMARY_LOCK` 同理，
    /// 「改 static + 断言」的那几条串行化，避免互相把对方的等级改掉。
    static LEVEL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn lock_level() -> std::sync::MutexGuard<'static, ()> {
        LEVEL_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wc-log-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// 过滤线的判定：低于 min_level 的不写，高于的照写。
    ///
    /// 只断言返回值（`false` = 没写），不碰真实文件：测试进程里 `LOG_DIR`
    /// 没 init，`append` 自己会直接返回。
    #[test]
    fn log_at_filters_below_min_level() {
        let _guard = lock_level();
        let was_pinned = LEVEL_PINNED.swap(false, Ordering::Relaxed);

        MIN_LEVEL.store(Level::Info as u8, Ordering::Relaxed);
        assert!(!log_at("debug", "renderer", "被过滤"));
        assert!(log_at("info", "renderer", "写"));
        assert!(log_at("warn", "renderer", "写"));
        assert!(log_at("error", "renderer", "写"));
        // 非法等级按 info 处理，不能因为拼错就静默丢条日志
        assert!(log_at("nonsense", "renderer", "写"));

        MIN_LEVEL.store(Level::Error as u8, Ordering::Relaxed);
        assert!(!log_at("warn", "renderer", "被过滤"));
        assert!(log_at("error", "renderer", "写"));

        MIN_LEVEL.store(Level::Info as u8, Ordering::Relaxed);
        LEVEL_PINNED.store(was_pinned, Ordering::Relaxed);
    }

    /// 设置里那个值就是 Zustand persist 的 `wishfulclaw-settings.state.logLevel`。
    #[test]
    fn level_from_settings_reads_zustand_persist() {
        let dir = temp_dir("settings");
        let settings = dir.join("settings");
        std::fs::create_dir_all(&settings).unwrap();

        std::fs::write(
            settings.join("general.json"),
            r#"{"wishfulclaw-settings":{"state":{"logLevel":"debug"},"version":3}}"#,
        )
        .unwrap();
        assert_eq!(level_from_settings(&dir), Some("debug"));

        // 非法值 ⇒ None（调用方回退默认），绝不能把「拼错的等级」当成「全开」
        std::fs::write(
            settings.join("general.json"),
            r#"{"wishfulclaw-settings":{"state":{"logLevel":"loud"}}}"#,
        )
        .unwrap();
        assert_eq!(level_from_settings(&dir), None);

        // 文件不在 ⇒ None
        std::fs::remove_file(settings.join("general.json")).unwrap();
        assert_eq!(level_from_settings(&dir), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 环境变量钉住后，设置页的改动不能把它顶掉（与 Electron
    /// `hasEnvLogLevelOverride` 同语义）；解除钉住后设置才生效。
    #[test]
    fn pinned_level_survives_settings() {
        let _guard = lock_level();
        let dir = temp_dir("pin");
        let settings = dir.join("settings");
        std::fs::create_dir_all(&settings).unwrap();
        std::fs::write(
            settings.join("general.json"),
            r#"{"wishfulclaw-settings":{"state":{"logLevel":"debug"}}}"#,
        )
        .unwrap();

        let was_pinned = LEVEL_PINNED.swap(true, Ordering::Relaxed);
        MIN_LEVEL.store(Level::Warn as u8, Ordering::Relaxed);
        assert_eq!(apply_level_from_settings(&dir), Level::Warn);
        assert_eq!(set_min_level("debug"), Level::Warn);
        assert_eq!(min_level(), Level::Warn);

        LEVEL_PINNED.store(false, Ordering::Relaxed);
        assert_eq!(apply_level_from_settings(&dir), Level::Debug);
        assert_eq!(min_level(), Level::Debug);

        MIN_LEVEL.store(Level::Info as u8, Ordering::Relaxed);
        LEVEL_PINNED.store(was_pinned, Ordering::Relaxed);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T-552：设置文件还没写出来时，默认必须是 `error`。
    ///
    /// 现场：新电脑、设置页显示「仅错误」，日志里仍是成片 `[INFO]` ——
    /// 因为老代码在这里回落 `min_level()`（进程初值 `Info`），
    /// 而 UI 侧的 `DEFAULT_LOG_LEVEL` 是 `error`。两处默认必须一致。
    #[test]
    fn missing_settings_falls_back_to_error() {
        let _guard = lock_level();
        let dir = temp_dir("nosettings");
        LEVEL_PINNED.store(false, Ordering::Relaxed);
        // 故意先弄成 Info，证明回落不依赖当前进程值
        MIN_LEVEL.store(Level::Info as u8, Ordering::Relaxed);

        assert_eq!(apply_level_from_settings(&dir), Level::Error);
        assert_eq!(min_level(), Level::Error);

        MIN_LEVEL.store(Level::Info as u8, Ordering::Relaxed);
        LEVEL_PINNED.store(false, Ordering::Relaxed);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T-381 追加（2026-11-18）：dev 构建全开，打包版听设置。
    ///
    /// 用户口径：「不是应该 dev 模式就是调试么」—— 是。开发环境不该先去设置页
    /// 调一趟才能拿到证据，尤其抖这种撞运气的问题。
    #[test]
    fn dev_build_ignores_quiet_settings() {
        let _guard = lock_level();
        let dir = temp_dir("devbuild");
        let settings = dir.join("settings");
        std::fs::create_dir_all(&settings).unwrap();
        std::fs::write(
            settings.join("general.json"),
            r#"{"wishfulclaw-settings":{"state":{"logLevel":"error"}}}"#,
        )
        .unwrap();

        LEVEL_PINNED.store(false, Ordering::Relaxed);
        // dev：设置里写着「仅错误」也不采纳
        assert_eq!(apply_level_for_build(&dir, true), Level::Debug);
        // 打包版：照设置走
        assert_eq!(apply_level_for_build(&dir, false), Level::Error);

        // dev 下被 env 钉住时，env 仍然最大
        LEVEL_PINNED.store(true, Ordering::Relaxed);
        MIN_LEVEL.store(Level::Warn as u8, Ordering::Relaxed);
        assert_eq!(apply_level_for_build(&dir, true), Level::Warn);

        LEVEL_PINNED.store(false, Ordering::Relaxed);
        MIN_LEVEL.store(Level::Info as u8, Ordering::Relaxed);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `log:read` 要真读到东西：末 N 行，超量取尾部。
    #[test]
    fn read_recent_returns_tail_lines() {
        let dir = temp_dir("recent");
        let logs = dir.join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(
            logs.join(format!("{}.log", today_stamp())),
            "a\nb\nc\nd\n",
        )
        .unwrap();

        assert_eq!(read_recent(&dir, 2), "c\nd\n");
        assert_eq!(read_recent(&dir, 99), "a\nb\nc\nd\n");
        assert_eq!(read_recent(&dir, 0), "");

        let _ = std::fs::remove_dir_all(&dir);
    }
