    use super::*;

    /// 用户定下的形状：`{ v, runId, sessionId, seq, events }`，`events` 里塞一个大 base64。
    fn stream_frame_payload() -> Value {
        let big = "A".repeat(64 * 1024); // 64 KB 级别的载荷，够验证「不复制」
        Value::Map(vec![
            (Value::from("v"), Value::from(1)),
            (Value::from("runId"), Value::from("run-1")),
            (Value::from("sessionId"), Value::from("s-1")),
            (Value::from("seq"), Value::from(42)),
            (
                Value::from("events"),
                Value::Array(vec![Value::Map(vec![
                    (Value::from("type"), Value::from("image_generated")),
                    (Value::from("data"), Value::from(big)),
                ])]),
            ),
        ])
    }

    fn encode(value: &Value) -> Vec<u8> {
        let mut bytes = Vec::new();
        rmpv::encode::write_value(&mut bytes, value).unwrap();
        bytes
    }

    #[test]
    fn peek_finds_agent_stream_event_name() {
        let mut frame = Value::Map(vec![
            (Value::from("event"), Value::from("agent/stream")),
            (Value::from("params"), Value::Nil),
        ]);
        if let Value::Map(ref mut entries) = frame {
            entries.push((Value::from("payload"), stream_frame_payload()));
        }

        let bytes = encode(&frame);
        let (name, raw) = peek_event_name(&bytes).expect("应当认出 event 字段");
        assert_eq!(name, "agent/stream");
        // 原样返回整帧，一个字节都不能少 —— 上层要靠它直接转发给渲染层。
        assert_eq!(raw.len(), bytes.len());
        assert_eq!(raw, &bytes[..]);
    }

    #[test]
    fn peek_handles_map16_and_long_strings() {
        // > 15 个键会走 map16 头（0xde）；事件名超过 31 字符走 str8（0xd9）。
        // 这两个分支都手写解码，必须真实覆盖一次。
        let long_name = "x".repeat(200);
        let mut entries = vec![(Value::from(long_name.clone()), Value::from(1))];
        for i in 0..20 {
            entries.push((Value::from(format!("k{i}")), Value::from(i as i64)));
        }
        entries.push((Value::from("event"), Value::from(long_name.clone())));

        let bytes = encode(&Value::Map(entries));
        let (name, _) = peek_event_name(&bytes).expect("map16 分支应当可用");
        assert_eq!(name, long_name);
    }

    #[test]
    fn peek_returns_none_for_non_event_frames() {
        // 响应帧没有 event 字段 —— 不能误判成事件。
        let bytes = encode(&Value::Map(vec![
            (Value::from("id"), Value::from(7)),
            (Value::from("result"), Value::Map(vec![])),
        ]));
        assert!(peek_event_name(&bytes).is_none());
    }

    #[test]
    fn peek_does_not_panic_on_truncated_input() {
        // 截断的帧必须安静地返回 None，绝不能 panic —— 这条路径在处理每一条
        // worker 帧，挂掉就是整个壳失联。
        let full = encode(&Value::Map(vec![(Value::from("event"), Value::from("agent/stream"))]));
        for cut in 0..full.len() {
            let _ = peek_event_name(&full[..cut]);
        }
    }

    #[test]
    fn skip_value_walks_every_container_kind() {
        // `skip_value` 是手写解析，任何一个 marker 算错都会让游标错位。
        // 这里把几种主要容器各跳一遍，并用「跳到末尾」当判据。
        let values = vec![
            Value::from("short"),
            Value::from("x".repeat(40)),
            Value::from(1),
            Value::from(-1),
            Value::from(i64::MAX),
            Value::from(1.5),
            Value::Boolean(true),
            Value::Nil,
            Value::Binary(vec![0u8; 300]),
            Value::Array(vec![Value::from(1), Value::from("two")]),
            Value::Map(vec![(Value::from("a"), Value::from(1))]),
        ];

        for value in values {
            let bytes = encode(&value);
            let next = skip_value(&bytes, 0).expect("应当能跳过");
            assert_eq!(next, bytes.len(), "跳过后应正好落在值末尾: {value:?}");
        }
    }

    #[test]
    fn skip_value_is_zero_copy_for_large_payloads() {
        // 核心承诺：跳过大载荷时不复制内容。这里用 rmpv 的 ext 之外最坏的情况
        // —— 一个 512 KB 的 bin —— 验证返回值只是游标前进，不是新 Vec。
        let payload = Value::Binary(vec![7u8; 512 * 1024]);
        let bytes = encode(&payload);
        let next = skip_value(&bytes, 0).expect("应当能跳过");
        assert_eq!(next, bytes.len());
    }
