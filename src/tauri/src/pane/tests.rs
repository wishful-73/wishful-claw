    use super::args::bounds_of;
    use super::cdp::{pane_id_from_web_contents_id, parse_viewport_size, png_dimensions};
    use super::registry::is_valid_pane_id;

    /// 截图尺寸必须报**图片真实像素**（T-265）。
    ///
    /// 原来报 `getLayoutMetrics` 的 `clientWidth` —— CSS 逻辑像素、还要扣滚动条，
    /// 实测回执 369×956 而图本身 576×1434。用户拿同一页对比，数字跟着有没有
    /// 滚动条一起变，三处口径互不相同。
    ///
    /// 这里钉住 PNG 头的解析：8 字节签名 + 长度 + `IHDR` + 宽 + 高（大端）。
    #[test]
    fn png_dimensions_read_from_ihdr() {
        use base64::Engine;
        // 1×1 PNG 的 IHDR 段：宽=1 高=1
        let mut head = Vec::new();
        head.extend_from_slice(b"\x89PNG\r\n\x1a\n"); // 签名
        head.extend_from_slice(&13u32.to_be_bytes()); // IHDR 长度
        head.extend_from_slice(b"IHDR");
        head.extend_from_slice(&576u32.to_be_bytes()); // 宽
        head.extend_from_slice(&1434u32.to_be_bytes()); // 高
        head.extend_from_slice(&[8, 6, 0, 0, 0]); // 位深/颜色类型等，凑够 24 字节
        let b64 = base64::engine::general_purpose::STANDARD.encode(&head);
        assert_eq!(png_dimensions(&b64), Some((576, 1434)));
    }

    /// 不是 PNG / 数据太短 / 宽高为 0 ⇒ `None`，让调用方退回 CSS 视口，
    /// **绝不能**返回一个编出来的尺寸。
    #[test]
    fn png_dimensions_reject_non_png() {
        use base64::Engine;
        let enc = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);

        // 太短
        assert_eq!(png_dimensions(&enc(b"short")), None);
        // 签名不对
        let mut bad = vec![0u8; 32];
        bad[12..16].copy_from_slice(b"IHDR");
        assert_eq!(png_dimensions(&enc(&bad)), None);
        // 是 PNG 但宽高为 0
        let mut zero = Vec::new();
        zero.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        zero.extend_from_slice(&13u32.to_be_bytes());
        zero.extend_from_slice(b"IHDR");
        zero.extend_from_slice(&0u32.to_be_bytes());
        zero.extend_from_slice(&0u32.to_be_bytes());
        zero.extend_from_slice(&[8, 6, 0, 0, 0]);
        assert_eq!(png_dimensions(&enc(&zero)), None);
    }

    /// `user_agent_metadata` 必须让 brands 与 UA 字符串**同源**（T-265 / BUG-A）。
    ///
    /// 实测的病：`SetUserAgent` 只改字符串，client hints 没动 ⇒
    /// `navigator.userAgent` 说 Chrome、`userAgentData.brands` 说 Microsoft Edge，
    /// 服务端 `Sec-CH-UA` 也是 Edge。两边一对比就判定「这客户端在伪装」。
    #[test]
    fn user_agent_metadata_matches_the_browser_token() {
        let edge = super::cdp::user_agent_metadata(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0",
        );
        let brands = edge["brands"].to_string();
        assert!(brands.contains("Microsoft Edge"), "带 Edg/ 必须报 Edge: {brands}");
        assert!(!brands.contains("Google Chrome"), "不能同时报 Chrome: {brands}");
        assert_eq!(edge["platform"], "Windows");
        assert_eq!(edge["mobile"], false);
        // 版本取 Chrome/ 那一串（Chromium 内核版本，Edge 也是它）
        assert_eq!(edge["fullVersion"], "145.0.0.0");

        let chrome = super::cdp::user_agent_metadata(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
        );
        assert!(chrome["brands"].to_string().contains("Google Chrome"));
        assert!(!chrome["brands"].to_string().contains("Microsoft Edge"));

        // Android + Mobile ⇒ mobile=true、platform=Android
        let android = super::cdp::user_agent_metadata(
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        );
        assert_eq!(android["platform"], "Android");
        assert_eq!(android["mobile"], true);

        // Firefox 没有 UA-CH，送元数据反而露馅 ⇒ 全空
        let firefox = super::cdp::user_agent_metadata(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0",
        );
        assert!(firefox["brands"].as_array().is_some_and(|b| b.is_empty()));
        assert_eq!(firefox["mobile"], false);
    }

    /// 非 Chromium 内核**一律**报「无 hints」（T-270 / BUG-A2）。
    ///
    /// 原来只挡了 Firefox，iOS Safari 的 UA 没有 `Chrome/` 就掉进 else 分支，
    /// 被报成「Chromium 16 + Google Chrome 16」—— 版本还从 `Version/16.6`
    /// 截成了 `16`。真 Safari 根本不发 UA-CH，送这个等于自曝伪装。
    ///
    /// 注意「无 hints」不等于「空对象」：`userAgentMetadata` 的字段是 CDP 必填项，
    /// 空对象会被整条拒绝，于是 UA 与 hints 又撕裂了。
    #[test]
    fn user_agent_metadata_is_empty_for_non_chromium_engines() {
        // 手机态预设用的就是这两条（`browser-device-presets.ts`）
        let ios = super::cdp::user_agent_metadata(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 \
             (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
        );
        assert_eq!(
            ios["brands"].as_array().map(|b| b.len()),
            Some(0),
            "iOS Safari 不该报品牌: {ios}"
        );
        assert_eq!(ios["fullVersion"], "", "更不该把 16.6 截成 16: {ios}");
        // 必填项一个都不能缺，缺了 CDP 会拒掉整条 override
        for key in [
            "brands",
            "fullVersionList",
            "fullVersion",
            "platform",
            "platformVersion",
            "architecture",
            "model",
            "mobile",
            "bitness",
            "wow64",
        ] {
            assert!(!ios[key].is_null(), "缺字段 {key}: {ios}");
        }

        let ipad = super::cdp::user_agent_metadata(
            "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 \
             (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
        );
        assert_eq!(ipad["brands"].as_array().map(|b| b.len()), Some(0));

        // 反过来钉住：真 Chromium 内核必须仍然送，别把判据写成了「一律全空」
        let android = super::cdp::user_agent_metadata(
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        );
        assert_eq!(android["fullVersion"], "120.0.0.0");
        assert!(android["brands"].to_string().contains("Google Chrome"));
    }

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
