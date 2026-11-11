    use super::args::bounds_of;
    use super::cdp::{pane_id_from_web_contents_id, parse_viewport_size};
    use super::registry::is_valid_pane_id;

    /// `pane:capture` 的尺寸解析（T-263 / BUG-1 的配套设施）。
    ///
    /// CDP 的回执有两层形状：`CallDevToolsProtocolMethod` 给的是 `{result:{...}}`，
    /// 也可能直接给 `{...}`。两种都得认 —— 认错就退回 0×0，截图照出但文案是错的。
    #[test]
    fn viewport_size_reads_both_cdp_shapes() {
        // 完整响应（带 result 外壳）+ cssVisualViewport
        let wrapped = r#"{"result":{"metrics":{"cssVisualViewport":{"clientWidth":908,"clientHeight":956}}}}"#;
        assert_eq!(parse_viewport_size(wrapped), Some((908.0, 956.0)));

        // 只有 metrics 一层（无 result 外壳）
        let bare = r#"{"metrics":{"cssVisualViewport":{"clientWidth":390,"clientHeight":844}}}"#;
        assert_eq!(parse_viewport_size(bare), Some((390.0, 844.0)));
    }

    /// 没有 `cssVisualViewport` 时退回 `cssLayoutViewport` —— 老浏览器/某些
    /// 仿真状态下只给后者，缺这个回退会让截图尺寸恒为 0×0。
    #[test]
    fn viewport_size_falls_back_to_layout_viewport() {
        let raw = r#"{"result":{"metrics":{"cssLayoutViewport":{"clientWidth":1200,"clientHeight":800}}}}"#;
        assert_eq!(parse_viewport_size(raw), Some((1200.0, 800.0)));
    }

    /// 拿不到就返回 `None`，**不猜默认值** —— 调用方据此退回 0×0，
    /// 用户看到的是「尺寸未知」，而不是一个编出来的数字。
    #[test]
    fn viewport_size_is_none_when_absent() {
        assert_eq!(parse_viewport_size("{}"), None);
        assert_eq!(parse_viewport_size(r#"{"metrics":{}}"#), None);
        assert_eq!(parse_viewport_size("not json"), None);
        // 只有宽没有高：也是缺，不能拿宽度糊弄过去
        assert_eq!(
            parse_viewport_size(r#"{"metrics":{"cssVisualViewport":{"clientWidth":100}}}"#),
            None
        );
    }

    /// shim 的 `getWebContentsId()` 返回 `-序号`，`__paneId` 是 `wv-序号`。
    /// 两边的约定就靠这一条测试盯住 —— 谁改了 shim 的生成规则却没改这里，
    /// 表现是「清除浏览数据点了没反应」，不报错，极难查。
    #[test]
    fn web_contents_id_round_trips_to_pane_id() {
        assert_eq!(pane_id_from_web_contents_id(-1).unwrap(), "wv-1");
        assert_eq!(pane_id_from_web_contents_id(-7).unwrap(), "wv-7");
        assert_eq!(pane_id_from_web_contents_id(-1234).unwrap(), "wv-1234");

        // 反解出来的 id 必须是合法 pane id，否则会被 `id_of` 那一层挡掉
        for raw in [-1_i64, -7, -1234] {
            let pane = pane_id_from_web_contents_id(raw).unwrap();
            assert!(is_valid_pane_id(&pane), "{pane} 不是合法 pane id");
        }
    }

    /// 正整数是 Electron 的 webContentsId，Tauri 壳里不存在 —— 必须明确报错，
    /// 不能猜成 `wv-{n}`（那会去操作一个不存在或别人的面板）。
    #[test]
    fn positive_web_contents_id_is_rejected() {
        assert!(pane_id_from_web_contents_id(0).is_err());
        assert!(pane_id_from_web_contents_id(7).is_err());
        assert!(pane_id_from_web_contents_id(i64::MAX).is_err());
    }

    #[test]
    fn pane_ids_accept_safe_labels_only() {
        assert!(is_valid_pane_id("browser-main"));
        assert!(is_valid_pane_id("freechat_deepseek1"));
        assert!(!is_valid_pane_id(""));
        assert!(!is_valid_pane_id("a b"));
        assert!(!is_valid_pane_id("pane/1"));
        assert!(!is_valid_pane_id("主面板"));
        assert!(!is_valid_pane_id(&"x".repeat(65)));
    }

    #[test]
    fn bounds_require_all_four_numbers() {
        let args = rmpv::Value::Map(vec![
            (rmpv::Value::from("x"), rmpv::Value::from(10)),
            (rmpv::Value::from("y"), rmpv::Value::from(20)),
            (rmpv::Value::from("width"), rmpv::Value::from(300)),
        ]);
        let err = bounds_of(&args).unwrap_err();
        assert!(err.contains("height"), "缺 height 必须点名: {err}");

        let args = rmpv::Value::Map(vec![
            (rmpv::Value::from("x"), rmpv::Value::from(10.5)),
            (rmpv::Value::from("y"), rmpv::Value::from(20)),
            (rmpv::Value::from("width"), rmpv::Value::from(300)),
            (rmpv::Value::from("height"), rmpv::Value::from(400.25)),
        ]);
        assert_eq!(bounds_of(&args).unwrap(), (10.5, 20.0, 300.0, 400.25));
    }

    #[test]
    fn non_pane_channels_are_not_claimed() {
        // 前缀守卫：少了这行，`pane:*` 之外的一切都会被这一层认领成 None 之外的东西。
        assert!(!crate::pane::is_pane_channel("browser:clear-cache"));
        assert!(crate::pane::is_pane_channel("pane:create"));
    }
