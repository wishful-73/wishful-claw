    use super::*;

    fn entry(name: &str, path: &str) -> AppEntry {
        AppEntry::new(name, path, false, false)
    }

    /// 主仓 `app-scan.ts:142` 的注释例子逐条对齐。
    #[test]
    fn initials_follow_main_repo_examples() {
        assert_eq!(compute_initials("Wishful Claw"), "wc");
        assert_eq!(compute_initials("wishfulClaw"), "wc");
        assert_eq!(compute_initials("WeChat"), "wc");
        // 汉字算词首边界的一部分：`微信` 只有首字，后面没有大写可判。
        assert_eq!(compute_initials("微信"), "微");
    }

    #[test]
    fn compact_strips_separators() {
        assert_eq!(compact_form("Wishful Claw"), "wishfulclaw");
        assert_eq!(compact_form("a-b_c.d"), "abcd");
    }

    /// 中文名必须算出全拼和首字母，英文名一个都不算。
    #[test]
    fn pinyin_only_for_chinese_names() {
        let (full, initials) = pinyin_variants("微信");
        assert_eq!(full.as_deref(), Some("weixin"));
        assert_eq!(initials.as_deref(), Some("wx"));

        let (full, initials) = pinyin_variants("Notepad");
        assert!(full.is_none());
        assert!(initials.is_none());
    }

    /// 卸载器 / 帮助文档一类不进索引。
    #[test]
    fn helper_only_entries_are_skipped() {
        assert!(is_skipped_name("Uninstall Foo"));
        assert!(is_skipped_name("Foo 卸载"));
        assert!(is_skipped_name("README"));
        assert!(is_skipped_name("帮助文档"));
        assert!(!is_skipped_name("Visual Studio Code"));
        assert!(!is_skipped_name("微信"));
    }

    /// 五档优先级：全等 > 前缀 > 拼音全拼前缀 > 拼音首字母前缀 > 子串。
    #[test]
    fn scoring_ladder_is_ordered() {
        let exact = entry("wx", "a.lnk");
        assert_eq!(score_for(&exact, "wx"), score::EXACT);

        let prefix = entry("wxwork", "b.lnk");
        assert_eq!(score_for(&prefix, "wx"), score::PREFIX);

        let weixin = entry("微信", "c.lnk");
        assert_eq!(score_for(&weixin, "wei"), score::PINYIN_FULL_PREFIX);
        assert_eq!(score_for(&weixin, "wx"), score::PINYIN_INITIALS_PREFIX);

        let contains = entry("MyWeiApp", "d.lnk");
        assert_eq!(
            score_for(&contains, "wei"),
            score::SUBSTRING_BASE - 2 // `My` 两个字符
        );
    }

    /// 历史条目的 +1000 必须压过任何非历史条目 —— **哪怕是更差的匹配方式**。
    ///
    /// 主仓 `app-list.ts:214` 就是无条件 `score += 1000`：历史项用「前缀」命中，
    /// 也要排在非历史项的「全等」前面。这是刻意的产品口径 —— 刚用过的应用
    /// 比匹配得更准的陌生应用更可能是你要的。
    #[test]
    fn history_always_leads() {
        let history_prefix = AppEntry {
            is_history: true,
            ..entry("zzz", "h.lnk")
        };
        let plain_exact = entry("wx", "e.lnk");
        // 历史 + 前缀（90 + 1000）压过非历史 + 全等（100）。
        assert!(
            score_for(&history_prefix, "zz") > score_for(&plain_exact, "wx"),
            "历史项必须领先，实际 {} vs {}",
            score_for(&history_prefix, "zz"),
            score_for(&plain_exact, "wx")
        );

        // 同一条目加不加历史，差值正好是 1000。
        let without = entry("zzz", "h.lnk");
        assert_eq!(
            score_for(&history_prefix, "zz") - score_for(&without, "zz"),
            score::HISTORY_BOOST
        );
    }

    /// 一个都不命中时返回 -1，不能混进结果里。
    #[test]
    fn no_match_returns_negative() {
        assert_eq!(score_for(&entry("Notepad", "n.lnk"), "zzz"), -1);
    }

    /// 空关键词不搜（渲染层此时显示最近使用）。
    #[test]
    fn empty_query_returns_nothing() {
        let entries = vec![entry("Notepad", "n.lnk")];
        assert!(search(&entries, "").is_empty());
        assert!(search(&entries, "   ").is_empty());
    }

    /// 结果上限 50，且分数降序。
    #[test]
    fn search_caps_at_fifty_and_sorts() {
        let entries: Vec<AppEntry> = (0..80)
            .map(|i| entry(&format!("app{i:02}"), &format!("{i}.lnk")))
            .collect();
        let results = search(&entries, "app");
        assert_eq!(results.len(), 50);
        assert_eq!(results[0].name, "app00");
    }

    /// 合并顺序：历史在前，其余按名字；`syscmd:` 条目一定进得来。
    #[test]
    fn merge_puts_history_first_and_includes_system_entries() {
        let config = Config {
            launch_history: vec![CustomApp {
                name: "Zed".into(),
                path: "C:\\Windows\\System32\\cmd.exe".into(),
            }],
            ..Config::default()
        };
        let merged = build_entries(&config);
        assert_eq!(merged[0].name, "Zed");
        assert!(merged[0].is_history);
        // 系统条目按建表顺序存在于 rest 中（会被 sort 打乱位置，但一定在）。
        assert!(merged
            .iter()
            .any(|e| e.path == format!("{SYS_CMD_PREFIX}ms-settings:display")));
        // 系统条目报 `isSystem`，渲染层靠它画「系统」标。
        assert!(merged.iter().any(|e| e.is_system));
    }

    /// 历史里指向已删除文件的条目要自动消失，而不是留个死项。
    #[test]
    fn missing_history_target_is_dropped() {
        let config = Config {
            launch_history: vec![CustomApp {
                name: "Gone".into(),
                path: "C:\\definitely\\not\\here.exe".into(),
            }],
            ..Config::default()
        };
        let merged = build_entries(&config);
        assert!(!merged.iter().any(|e| e.name == "Gone"));
    }

    /// `syscmd:` 不能被当成路径判存在，否则整批系统条目都会消失。
    #[test]
    fn system_prefix_counts_as_existing() {
        assert!(launch_target_exists("syscmd:ms-settings:display"));
        assert!(!launch_target_exists("C:\\definitely\\not\\here.exe"));
    }

    /// JSON 形状必须带渲染层读的字段名。
    #[test]
    fn json_uses_renderer_field_names() {
        let weixin = AppEntry::new("微信", "C:\\wx.lnk", true, false);
        let value = weixin.to_json();
        assert_eq!(value["name"], "微信");
        assert_eq!(value["pinyinFull"], "weixin");
        assert_eq!(value["pinyinInitials"], "wx");
        assert_eq!(value["isHistory"], true);
        assert!(value.get("isSystem").is_none(), "非系统项不该塞 isSystem");

        let system = AppEntry::new("服务", "syscmd:services.msc", false, true);
        assert_eq!(system.to_json()["isSystem"], true);
    }

    /// 缓存要能在失效后重建（`invalidate` 之后重扫能看到新条目）。
    #[test]
    fn index_cache_can_be_invalidated() {
        let index = Index::new();
        let config = Config::default();
        let first = index.entries(&config);
        // 同一份配置第二次走缓存，内容一致。
        let second = index.entries(&config);
        assert_eq!(first.len(), second.len());
        index.invalidate();
        let third = index.entries(&config);
        assert_eq!(first.len(), third.len());
    }
