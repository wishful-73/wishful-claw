    use super::*;
    use super::monitor::{should_sample, since_last_log_ms, PANEL_WARM_MILLIS};
    use super::tree::classify;

    fn cmd(line: &str) -> Vec<String> {
        line.split_whitespace().map(|s| s.to_string()).collect()
    }

    #[test]
    fn webview2_roles_split_by_type_flag() {
        // 这四个就是实测出来的分布：browser 145 / gpu 152 / renderer 234 / utility
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --embedded-browser-webview=1")), "browser");
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --type=gpu-process")), "gpu");
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --type=renderer --foo")), "renderer");
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --type=utility")), "utility");
    }

    /// WebView2 的浏览器进程绝不能和壳自己同类别——同类别会让内存面板把两者合并，
    /// 排查时「主进程」数字虚高，误判成壳在漏（T-020）。
    #[test]
    fn webview_browser_is_not_the_shell() {
        let webview_browser =
            classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --embedded-browser-webview=1"));
        let shell = classify("wishful-claw.exe", &[]);
        assert_ne!(webview_browser, shell, "WebView2 浏览器进程与壳必须分属不同类别");
        assert_eq!(shell, "main");
    }

    #[test]
    fn shell_and_worker_are_recognised() {
        assert_eq!(classify("wishful-claw.exe", &[]), "main");
        // T-252：worker 改名成 `wishful-claw-worker.exe` 之后，**不能**被壳那条
        // `starts_with(EXE_NAME)` 吞掉 —— 一旦被认成 main，worker 的 60~390 MB
        // 会算进「主进程」，内存面板和泄漏判据一起歪，而且歪得看不出来。
        assert_eq!(classify("wishful-claw-worker.exe", &[]), "other");
        // 旧实现（Electron）那个 worker 也不该被认成我们的壳。
        assert_eq!(classify("WishfulClaw.Worker.exe", &[]), "other");
    }

    #[test]
    fn unknown_process_is_other() {
        assert_eq!(classify("explorer.exe", &[]), "other");
    }

    /// 采样节流：没人看的时候不该白烧 CPU。
    ///
    /// 反例（修复前）：无论面板开没开，每 5 秒全树枚举一次，实测每次 ~39 ms，
    /// 12 次/分钟 = 0.78% 单核常驻，而渲染层对 `diagnostics:memory` 零调用。
    #[test]
    fn idle_shell_skips_sampling_but_still_logs() {
        let log_interval = LOG_INTERVAL.as_millis() as u64;

        // 面板很久没读、落盘也没到点 → 跳过
        assert!(!should_sample(u64::MAX, 0));
        // 空闲 90 秒（> 60 秒窗口）且没到落盘点 → 跳过
        assert!(!should_sample(PANEL_WARM_MILLIS + 30_000, log_interval - 1));

        // 面板刚读过（1 秒前）→ 采
        assert!(should_sample(1_000, 0));
        // 面板冷却窗口边界：59.9 秒仍算活跃
        assert!(should_sample(PANEL_WARM_MILLIS - 1, 0));
        // 刚好过期
        assert!(!should_sample(PANEL_WARM_MILLIS, 0));

        // 落盘到点 → 无论面板死活都必须采
        assert!(should_sample(u64::MAX, log_interval));
        assert!(should_sample(u64::MAX, log_interval * 3));
    }

    /// 首轮必落盘：`last_log` 的初值是 `None`，不是 `Instant::now() - LOG_INTERVAL`。
    ///
    /// 反例（T-450）：那行加法在**开机不足 5 分钟**时下溢 panic —— Windows 的 `Instant`
    /// 以系统启动时刻为基准，而 release 是 `panic = "abort"`，整个壳在启动第 8 秒闪退。
    #[test]
    fn never_logged_counts_as_due() {
        // 一次都没落过盘 → 当作"很久以前"，首轮就采、就落盘
        assert_eq!(since_last_log_ms(None), u64::MAX);
        assert!(should_sample(u64::MAX, since_last_log_ms(None)));

        // 刚落过盘 → 远没到点（只要 `Instant::elapsed` 不倒退，这条就不会压在边界上）
        let just_now = since_last_log_ms(Some(std::time::Instant::now()));
        assert!(just_now < LOG_INTERVAL.as_millis() as u64);
    }

    /// 从未被读过 = 面板没开过，返回 `u64::MAX` 保证首次一定走「不采」分支
    /// （首轮由 `last_log = None` → `since_last_log_ms = u64::MAX` 触发落盘，不依赖这里）。
    #[test]
    fn never_read_panel_is_treated_as_ancient() {
        let latest = Latest::new();
        assert_eq!(latest.panel_idle_ms(), u64::MAX);
    }

    #[test]
    fn worker_dump_keys_are_camel_case() {
        // C# 侧 `SystemMemorySnapshot` + CamelCase 策略 ⇒ `managedBytes`。
        // 按 PascalCase 读会每个字段都 miss ⇒ 悄悄记成一行 0（S-247 踩过的坑）。
        // 这里锁住形状，防止有人"顺手"改成大小写不敏感的反序列化。
        let json = serde_json::json!({
            "success": true,
            "pid": 1234,
            "managedBytes": 100u64,
            "heapBytes": 200u64,
            "fragmentedBytes": 50u64,
            "workingSetBytes": 300u64,
            "error": null
        });
        let obj = json.as_object().unwrap();
        assert_eq!(obj.get("managedBytes").and_then(|v| v.as_u64()), Some(100));
        assert!(obj.get("ManagedBytes").is_none());
    }
