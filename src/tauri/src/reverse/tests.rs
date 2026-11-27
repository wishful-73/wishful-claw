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
