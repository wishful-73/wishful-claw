    use super::*;

    /// 回归闸：worker 的工具调用外壳必须被剥掉（T-161）。
    ///
    /// 判据错的两种后果，都只在真机跑 agent 时才暴露：
    /// - 没剥 ⇒ `cron::handle` 收到 `{ toolName, input }`，所有字段校验报缺参数，
    ///   文案是「name / prompt / schedule are required」，看着像模型没传对，
    ///   实际是壳没解包；
    /// - 剥过头（`input` 不是对象也剥）⇒ 正向的扁平调用会被切坏。
    #[test]
    fn unwrap_tool_input_strips_input_but_keeps_flat_calls() {
        // ① worker 形态：剥出 input
        let wrapped = MpValue::Map(vec![
            (MpValue::from("toolName"), MpValue::from("CronAdd")),
            (
                MpValue::from("input"),
                MpValue::Map(vec![(MpValue::from("name"), MpValue::from("日报"))]),
            ),
        ]);
        assert_eq!(
            unwrap_tool_input(&wrapped),
            MpValue::Map(vec![(MpValue::from("name"), MpValue::from("日报"))])
        );

        // ② 正向形态：本来就是扁平的，原样返回
        let flat = MpValue::Map(vec![(MpValue::from("name"), MpValue::from("日报"))]);
        assert_eq!(unwrap_tool_input(&flat), flat);

        // ③ `input` 不是对象 ⇒ 不剥。剥了会得到一个 Nil 或字符串，
        //    后续字段校验一律报缺参数，掩盖真原因。
        let bad = MpValue::Map(vec![
            (MpValue::from("input"), MpValue::Nil),
            (MpValue::from("name"), MpValue::from("日报")),
        ]);
        assert_eq!(unwrap_tool_input(&bad), bad);

        // ④ 标量参数（`cron:delete` 正向传裸 id 的兼容形态）原样返回
        assert_eq!(
            unwrap_tool_input(&MpValue::from("job-1")),
            MpValue::from("job-1")
        );
    }

    /// 回归闸：`image:generate` 的**外层字段不能被 `input` 剥掉**（T-162）。
    ///
    /// 这条如果写成 `unwrap_tool_input`，症状是「用户在设置里选了图片模型，
    /// 出图却用了默认服务商」—— 界面上一点提示都没有，很难归因到壳。
    #[test]
    fn merge_tool_input_keeps_outer_fields_and_fills_gaps() {
        let params = MpValue::Map(vec![
            (MpValue::from("prompt"), MpValue::from("一只猫")),
            (MpValue::from("count"), MpValue::from(1)),
            (MpValue::from("imageProviderId"), MpValue::from("zhipu")),
            (
                MpValue::from("input"),
                MpValue::Map(vec![
                    // 与外层重名：外层必须赢
                    (MpValue::from("prompt"), MpValue::from("外层被覆盖就糟了")),
                    // 只存在于 input：要能兜回来
                    (MpValue::from("style"), MpValue::from("vivid")),
                ]),
            ),
        ]);

        let merged = merge_tool_input(&params);
        let MpValue::Map(entries) = &merged else {
            panic!("合并结果必须是 Map");
        };
        let get = |name: &str| {
            entries
                .iter()
                .find(|(k, _)| k.as_str() == Some(name))
                .map(|(_, v)| v.clone())
        };

        assert_eq!(get("prompt"), Some(MpValue::from("一只猫")));
        assert_eq!(get("count"), Some(MpValue::from(1)));
        assert_eq!(get("imageProviderId"), Some(MpValue::from("zhipu")));
        assert_eq!(get("style"), Some(MpValue::from("vivid")));

        // 没有 `input` 时原样返回（正向扁平调用）
        let flat = MpValue::Map(vec![(MpValue::from("prompt"), MpValue::from("猫"))]);
        assert_eq!(merge_tool_input(&flat), flat);

        // `input` 不是对象 ⇒ 不合并
        let bad = MpValue::Map(vec![
            (MpValue::from("prompt"), MpValue::from("猫")),
            (MpValue::from("input"), MpValue::Nil),
        ]);
        assert_eq!(merge_tool_input(&bad), bad);
    }

    /// 回归闸：等人点的请求必须比「人的上限」等得久（T-603 §3.2）。
    ///
    /// 判据错的后果只在真机上暴露：人 150 秒后才回「同意」，壳早就撒单回了「渲染端超时未回执」，
    /// 而渠道那头收不到任何解释 —— 表现就是「回了同意也没用」。
    /// 反向的错（所有 method 都 330 s）也不好：浏览器/MCP 卡住时要多等 3 分钟才能失败。
    #[test]
    fn interaction_methods_wait_longer_than_human_wait_limit() {
        // Worker `ToolCallTimeout.HumanWaitLimit` = 300 s，壳必须比它晚
        assert!(INTERACTION_TIMEOUT > Duration::from_secs(300));

        for method in INTERACTION_METHODS {
            assert_eq!(response_timeout(method), INTERACTION_TIMEOUT, "{method} 应等人");
        }

        // 不该等人的 request 仍然 150 s
        assert_eq!(response_timeout("browser/tool-request"), RESPONSE_TIMEOUT);
        assert_eq!(response_timeout("mcp:capability-list"), RESPONSE_TIMEOUT);

        // 每个「等人」的 method 都必须是已知的渲染端 method，否则这条超时设了也无人处理
        for method in INTERACTION_METHODS {
            assert!(is_renderer_method(method), "{method} 不在 RENDERER_METHODS 里");
        }
    }
