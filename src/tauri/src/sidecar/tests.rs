    use super::*;
    use super::entry::resolve_entry;
    use super::frame::*;
    use super::slot::{activity_is_busy, channels_have_running};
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

    // ── T-380 活跃度判据：五域任意一项有活物就不许回收 ──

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
    fn live_terminal_blocks_reclaim() {
        // 用户原话：「终端还挂着呢，它怎么就死了」—— 这条测试就是那个 bug 的哨兵。
        let result = activity(&[("channels", 0), ("terminals", 1)]);
        assert!(activity_is_busy(&result), "pty 还活着时不能回收 sidecar");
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
        // 五样全没了 = 真空闲，T-191 的回收必须照旧生效（不能为了修 T-380 把它废掉）。
        let result = activity(&[
            ("channels", 0),
            ("terminals", 0),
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
            MpValue::from("terminals"),
            MpValue::from("两"),
        )])));
        assert!(!activity_is_busy(&activity(&[("terminals", -1)])));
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
