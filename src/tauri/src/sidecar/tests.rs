    use super::*;
    use super::entry::{parse_major, pick_node, resolve_entry, NodeSource, MIN_NODE_MAJOR};
    use super::frame::*;
    use super::slot::{
        activity_is_busy, channels_have_running, decide_reclaim, Liveness, Reclaim,
        UNKNOWN_STREAK_LIMIT,
    };
    use std::path::Path;

    #[test]
    fn frame_has_big_endian_length_header() {
        let framed = frame(vec![1, 2, 3]).unwrap();
        assert_eq!(framed.len(), FRAME_HEADER_BYTES + 3);
        assert_eq!(&framed[..4], &[0, 0, 0, 3]);
        assert_eq!(&framed[4..], &[1, 2, 3]);
    }

    #[test]
    fn frame_rejects_oversized_body() {
        assert!(frame(vec![0u8; MAX_FRAME_BYTES + 1]).is_err());
    }

    #[test]
    fn encode_invoke_carries_kind_id_method_params() {
        let params = MpValue::Map(vec![(MpValue::from("a"), MpValue::from(1))]);
        let framed = encode_invoke(42, "channel/start", params).unwrap();
        let body = &framed[FRAME_HEADER_BYTES..];
        let value = rmpv::decode::read_value(&mut &body[..]).unwrap();
        assert_eq!(mp_str(&value, "kind").as_deref(), Some("invoke"));
        assert_eq!(mp_u64(&value, "id"), Some(42));
        assert_eq!(mp_str(&value, "method").as_deref(), Some("channel/start"));
        assert!(mp_get(&value, "params").is_some());
    }

    #[test]
    fn encode_hello_carries_kind_and_token() {
        let framed = encode_hello("abc").unwrap();
        let body = &framed[FRAME_HEADER_BYTES..];
        let value = rmpv::decode::read_value(&mut &body[..]).unwrap();
        assert_eq!(mp_str(&value, "kind").as_deref(), Some("hello"));
        assert_eq!(mp_str(&value, "token").as_deref(), Some("abc"));
    }

    #[test]
    fn call_result_ok_variant() {
        let reply = encode_call_result(7, Ok(MpValue::from("done")));
        assert_eq!(mp_str(&reply, "kind").as_deref(), Some("call-result"));
        assert_eq!(mp_u64(&reply, "id"), Some(7));
        assert_eq!(mp_bool(&reply, "ok"), Some(true));
        assert_eq!(
            mp_get(&reply, "result").and_then(|v| v.as_str()),
            Some("done")
        );
    }

    #[test]
    fn call_result_err_variant() {
        let reply = encode_call_result(8, Err("boom".to_string()));
        assert_eq!(mp_u64(&reply, "id"), Some(8));
        assert_eq!(mp_bool(&reply, "ok"), Some(false));
        assert_eq!(mp_str(&reply, "error").as_deref(), Some("boom"));
        // 失败时不该带 result —— 两个字段同时存在会让 sidecar 侧判断歧义
        assert!(mp_get(&reply, "result").is_none());
    }

    #[test]
    fn call_and_invoke_kinds_are_distinct() {
        // 回归闸：两个方向共用一个 kind 会让回包串台（见模块头注释）
        let invoke = encode_invoke(1, "x", MpValue::Nil).unwrap();
        let invoke_value = rmpv::decode::read_value(&mut &invoke[FRAME_HEADER_BYTES..]).unwrap();
        assert_eq!(mp_str(&invoke_value, "kind").as_deref(), Some("invoke"));

        let reply = encode_call_result(1, Ok(MpValue::Nil));
        assert_eq!(mp_str(&reply, "kind").as_deref(), Some("call-result"));
    }

    #[test]
    fn mp_helpers_tolerate_non_map() {
        assert!(mp_str(&MpValue::Nil, "x").is_none());
        assert!(mp_u64(&MpValue::Nil, "x").is_none());
        assert!(mp_bool(&MpValue::Nil, "x").is_none());
        assert!(mp_get(&MpValue::Nil, "x").is_none());
    }

    /// 回归闸（T-157）：dev 段必须命中**构建产物**，不能命中未打包源码。
    ///
    /// `src/sidecar/runtime.mjs` 是源码，`import '../main/channels/…'` 指向 `.ts`，
    /// 纯 Node 直接跑会失败。曾经两者共用一个名字表，命中的就是源码。
    #[test]
    fn resolve_entry_uses_bundled_runtime_in_dev() {
        // 显式指定入口时这条断言无意义（那是给人做反向验证的通道）
        if std::env::var("WISHFUL_CLAW_SIDECAR_ENTRY").is_ok() {
            return;
        }
        // dist 没构建过就跳过 —— 别把一个「忘了跑 build-sidecar」判成代码缺陷
        let bundled = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("sidecar")
            .join("dist")
            .join("runtime.mjs");
        if !bundled.is_file() {
            return;
        }

        let entry = resolve_entry().expect("dev 环境应能找到 sidecar 入口");
        let text = entry.to_string_lossy().replace('\\', "/");
        assert!(
            text.ends_with("sidecar/dist/runtime.mjs"),
            "应命中构建产物，实际 {text}"
        );
    }

    // ── T-564：node 顺位与出处 ──

    /// 四条顺位必须按文档里的顺序命中（T-564 §5.1）。
    ///
    /// 这条断言不验 IO，只验「谁压住谁」—— 而这一层一错，表现就是
    /// 「用户明明选了运行时，实际跑的却是另一份」，不报错，也看不出来。
    #[test]
    fn pick_node_honours_the_documented_order() {
        let (path, source) = pick_node(
            Some("C:/x/node.exe"),
            Some("C:/local/node.exe".into()),
            Some("C:/data/node.exe".into()),
            Some("C:/b/node.exe".into()),
        )
        .expect("显式指定应当命中");
        assert_eq!(path, "C:/x/node.exe");
        assert_eq!(source, NodeSource::Explicit);

        let (path, source) = pick_node(
            None,
            Some("C:/local/node.exe".into()),
            Some("C:/data/node.exe".into()),
            Some("C:/b/node.exe".into()),
        )
        .expect("本机已装的应当压过数据目录");
        assert_eq!(path, "C:/local/node.exe");
        assert_eq!(source, NodeSource::LocalInstalled);

        let (path, source) = pick_node(
            None,
            None,
            Some("C:/data/node.exe".into()),
            Some("C:/b/node.exe".into()),
        )
        .expect("数据目录应当压过安装目录");
        assert_eq!(path, "C:/data/node.exe");
        assert_eq!(source, NodeSource::DataRuntime);

        let (path, source) = pick_node(None, None, None, Some("C:/b/node.exe".into()))
            .expect("安装目录是最后一顺位");
        assert_eq!(path, "C:/b/node.exe");
        assert_eq!(source, NodeSource::Bundled);

        assert!(
            pick_node(None, None, None, None).is_none(),
            "全落空必须回 None —— 旧实现在这里回字面量 `node` 让 OS 去猜，正是 T-564 要去掉的那条"
        );
    }

    /// 空白环境变量等同「没指定」。
    ///
    /// `WISHFUL_CLAW_NODE=""` 在 Windows 上很常见（cmd 里 `set X=` 留下的是空串，
    /// 不是取消），若当成指定，sidecar 会拿着一个空路径去 spawn。
    #[test]
    fn blank_explicit_node_falls_through() {
        let (path, source) = pick_node(Some("   "), None, Some("C:/data/node.exe".into()), None)
            .expect("空白指定应当跳过去看下一顺位");
        assert_eq!(path, "C:/data/node.exe");
        assert_eq!(source, NodeSource::DataRuntime);
    }

    /// 四份来源的 label 必须互不相同，且本机那份要说清「试跑过」。
    ///
    /// 这就是 T-564 可观测性的核心：日志里要能一眼看出用的是谁。
    /// 以前最后一顺位只显示字面的 `node`，看不出它不属于我们——
    /// 于是「干净机器 runtime 没准备好、系统碰巧装了 node」会伪装成一切正常。
    #[test]
    fn node_source_labels_are_distinct() {
        assert!(
            NodeSource::LocalInstalled.label().contains("试跑"),
            "本机那份必须写明是试跑通过的，否则与「文件在」分不清"
        );
        let labels = [
            NodeSource::Explicit.label(),
            NodeSource::LocalInstalled.label(),
            NodeSource::DataRuntime.label(),
            NodeSource::Bundled.label(),
        ];
        let mut unique = labels.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), labels.len(), "四份来源的 label 必须互不相同");
    }

    /// 版本下限（T-564 §5.3）：18 已 EOL，老解释器跑市场插件会报语法错。
    #[test]
    fn node_version_floor_rejects_old_interpreters() {
        assert_eq!(parse_major("v26.13.1\n"), Some(26));
        assert_eq!(parse_major("v20.0.0"), Some(20));
        assert!(
            parse_major("v16.20.0").map_or(false, |major| major < MIN_NODE_MAJOR),
            "v16 必须被判为低于下限"
        );
        assert_eq!(parse_major(""), None);
        assert_eq!(parse_major("node: not found"), None);
    }

    // ── T-191 空闲回收的纯逻辑 ──

    /// 造一条 `sidecar/channels` 回包里的渠道条目。
    fn channel_entry(id: &str, status: &str) -> MpValue {
        MpValue::Map(vec![
            (MpValue::from("id"), MpValue::from(id)),
            (MpValue::from("status"), MpValue::from(status)),
        ])
    }

    #[test]
    fn running_channel_blocks_reclaim() {
        let result = MpValue::Array(vec![channel_entry("a", "running")]);
        assert!(
            channels_have_running(&result),
            "有 running 渠道时不能回收 —— 那是长连接"
        );
    }

    #[test]
    fn stopped_and_error_channels_do_not_block() {
        // error 是「启动失败」，不持有连接。若把它算活跃，
        // 一个配错 token 的渠道能让 sidecar 永不回收 —— 正是 T-191 要修的病。
        let result = MpValue::Array(vec![
            channel_entry("a", "stopped"),
            channel_entry("b", "error"),
        ]);
        assert!(!channels_have_running(&result));
    }

    #[test]
    fn running_among_others_blocks() {
        let result = MpValue::Array(vec![
            channel_entry("a", "stopped"),
            channel_entry("b", "running"),
        ]);
        assert!(channels_have_running(&result));
    }

    #[test]
    fn empty_or_malformed_channels_do_not_block() {
        assert!(!channels_have_running(&MpValue::Array(vec![])));
        // sidecar 若回了个非数组（或错误对象），不能当成「有活跃渠道」。
        assert!(!channels_have_running(&MpValue::Nil));
        assert!(!channels_have_running(&MpValue::Map(vec![])));
    }

    // ── T-380 活跃度判据：四域任意一项有活物就不许回收 ──

    /// 造一条 `sidecar/activity` 回包。
    fn activity(counts: &[(&str, i64)]) -> MpValue {
        MpValue::Map(
            counts
                .iter()
                .map(|(key, value)| (MpValue::from(*key), MpValue::from(*value)))
                .collect(),
        )
    }

    #[test]
    fn terminal_key_no_longer_blocks_reclaim() {
        // T-632：pty 已搬到 worker，sidecar 不再持有终端。
        // 就算回包里还带着 `terminals`，也不能再拿它挡住空闲回收（否则老 sidecar 永远不回收）。
        let result = activity(&[("channels", 0), ("terminals", 1)]);
        assert!(!activity_is_busy(&result), "terminals 已不在活跃度名单里");
    }

    #[test]
    fn live_ssh_mcp_and_extensions_block_reclaim() {
        assert!(activity_is_busy(&activity(&[("sshSessions", 1)])));
        assert!(activity_is_busy(&activity(&[("mcpServers", 2)])));
        assert!(activity_is_busy(&activity(&[("extensions", 3)])));
        assert!(activity_is_busy(&activity(&[("channels", 1)])));
    }

    #[test]
    fn all_zero_lets_reclaim() {
        // 四域全零 = 真空闲，T-191 的回收必须照旧生效（不能为了修 T-380 把它废掉）。
        let result = activity(&[
            ("channels", 0),
            ("sshSessions", 0),
            ("mcpServers", 0),
            ("extensions", 0),
        ]);
        assert!(!activity_is_busy(&result));
    }

    #[test]
    fn unknown_or_malformed_activity_does_not_block() {
        // 回包是跨进程来的：缺键、非数字、负数、非 map 一律按 0，不能当「有活物」。
        assert!(!activity_is_busy(&MpValue::Nil));
        assert!(!activity_is_busy(&MpValue::Map(vec![])));
        assert!(!activity_is_busy(&MpValue::Map(vec![(
            MpValue::from("sshSessions"),
            MpValue::from("两"),
        )])));
        assert!(!activity_is_busy(&activity(&[("sshSessions", -1)])));
        // 不认识的键不参与判断 —— 否则将来加个字段就把判据弄成永真。
        assert!(!activity_is_busy(&activity(&[("somethingElse", 5)])));
    }

    #[test]
    fn fresh_slot_reports_max_idle() {
        // 从没拉起过 ⇒ last_used == 0 ⇒ u64::MAX，任何阈值都判「不急」。
        let slot = Slot::new();
        assert_eq!(slot.idle_millis(), u64::MAX);
    }

    #[test]
    fn touch_resets_idle_counter() {
        let slot = Slot::new();
        slot.touch();
        // 刚记过 ⇒ 接近 0，远小于任何有意义的阈值。
        assert!(slot.idle_millis() < 5_000, "touch 之后空闲时长应归零");
    }

    // ── 「问不到 ≠ 没在用」（2026-12-11，老大裁定）──
    //
    // 以前的写法是 `None => false`，即两条路都问不到就按空闲回收。
    // 代价是一条静默断掉的渠道线（running 活在 sidecar 内存里，重起不会自动重连），
    // 所以改成「连续 UNKNOWN_STREAK_LIMIT 轮问不到才回收」。

    #[test]
    fn unknown_liveness_keeps_within_limit() {
        assert!(matches!(
            decide_reclaim(&Liveness::Unknown, 1),
            Reclaim::Keep
        ));
        assert!(matches!(
            decide_reclaim(&Liveness::Unknown, UNKNOWN_STREAK_LIMIT - 1),
            Reclaim::Keep
        ));
    }

    #[test]
    fn unknown_liveness_reclaims_at_limit() {
        assert!(matches!(
            decide_reclaim(&Liveness::Unknown, UNKNOWN_STREAK_LIMIT),
            Reclaim::Yes
        ));
        // 超过上限也不该变回 Keep —— 真卡死的进程不能靠多等一轮复活。
        assert!(matches!(
            decide_reclaim(&Liveness::Unknown, UNKNOWN_STREAK_LIMIT + 5),
            Reclaim::Yes
        ));
    }

    #[test]
    fn busy_and_idle_are_not_affected_by_streak() {
        // 只要问出了结论，不管刚才不明了几轮：活着就留，真空闲就收。
        assert!(matches!(
            decide_reclaim(&Liveness::Busy, 0),
            Reclaim::Keep
        ));
        assert!(matches!(
            decide_reclaim(&Liveness::Busy, UNKNOWN_STREAK_LIMIT + 1),
            Reclaim::Keep
        ));
        assert!(matches!(decide_reclaim(&Liveness::Idle, 0), Reclaim::Yes));
        assert!(matches!(
            decide_reclaim(&Liveness::Idle, UNKNOWN_STREAK_LIMIT + 1),
            Reclaim::Yes
        ));
    }

    #[test]
    fn streak_limit_is_three_rounds() {
        // 一次 lint：上限改了要同步重看上面三条断言与 UNKNOWN_STREAK_LIMIT 的注释。
        assert_eq!(UNKNOWN_STREAK_LIMIT, 3);
    }
