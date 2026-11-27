    use super::*;

    #[test]
    fn providers_cover_all_eight_types() {
        let list = providers();
        let types: Vec<&str> = list
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|d| d.get("type").and_then(JsonValue::as_str))
            .collect();
        assert_eq!(types.len(), 8, "provider 数量必须与旧实现一致");
        for expected in [
            "weixin-official",
            "feishu-bot",
            "qq-bot",
            "dingtalk-bot",
            "wecom-bot",
            "telegram-bot",
            "discord-bot",
            "whatsapp-bot",
        ] {
            assert!(types.contains(&expected), "缺少 provider：{expected}");
        }
    }

    #[test]
    fn every_provider_has_schema_fields() {
        for descriptor in providers().as_array().unwrap() {
            let ty = descriptor.get("type").and_then(JsonValue::as_str).unwrap();
            let schema = descriptor
                .get("configSchema")
                .and_then(JsonValue::as_array)
                .unwrap_or_else(|| panic!("{ty} 没有 configSchema"));
            assert!(!schema.is_empty(), "{ty} 的 configSchema 不能为空");
            for field in schema {
                assert!(
                    field.get("key").and_then(JsonValue::as_str).is_some(),
                    "{ty} 的 schema 字段缺 key"
                );
            }
        }
    }

    #[test]
    fn read_task_id_接受对象形态() {
        // 渲染层真实调用形状：`invoke(PLUGIN_SESSION_TASK_COMPLETE, { taskId })`
        let args = crate::bridge::json_to_mp(&json!({ "taskId": "abc-123" }));
        assert_eq!(read_task_id(&args), "abc-123");
    }

    #[test]
    fn read_task_id_接受裸字符串形态() {
        // `call_worker_mp` 对标量的兜底包装
        let args = MpValue::from("abc-123");
        assert_eq!(read_task_id(&args), "abc-123");
    }

    #[test]
    fn read_task_id_两头空白被裁掉() {
        // 带了空白的 taskId 如果原样转发，sidecar 侧 Map 查不到 ——
        // 回 `success: false`，看起来像「任务不存在」，实际是参数脏。
        let args = crate::bridge::json_to_mp(&json!({ "taskId": "  abc-123  " }));
        assert_eq!(read_task_id(&args), "abc-123");
    }

    #[test]
    fn read_task_id_缺字段或空串都回空() {
        assert_eq!(read_task_id(&MpValue::Nil), "");
        assert_eq!(read_task_id(&crate::bridge::json_to_mp(&json!({}))), "");
        assert_eq!(
            read_task_id(&crate::bridge::json_to_mp(&json!({ "taskId": "" }))),
            ""
        );
        assert_eq!(
            read_task_id(&crate::bridge::json_to_mp(&json!({ "taskId": "   " }))),
            ""
        );
        // 类型不对也算空 —— 别把 JSON 数字当 taskId 转发出去
        assert_eq!(
            read_task_id(&crate::bridge::json_to_mp(&json!({ "taskId": 42 }))),
            ""
        );
    }

    #[test]
    fn new_instance_id_is_21_url_safe_chars() {        for _ in 0..50 {
            let id = new_instance_id();
            assert_eq!(id.len(), 21);
            assert!(id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        }
    }

    #[test]
    fn new_instance_id_does_not_repeat() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..200 {
            assert!(seen.insert(new_instance_id()), "生成重复 id");
        }
    }

    #[test]
    fn weixin_default_base_url_matches_main_repo() {
        // 旧实现 `weixin-login.ts` 的 DEFAULT_WEIXIN_BASE_URL
        assert_eq!(DEFAULT_WEIXIN_BASE_URL, "https://ilinkai.weixin.qq.com");
    }

    /// 回归闸：`plugin:exec` 的两条必填参数必须在**拉起 sidecar 之前**拦下来。
    ///
    /// 放过去的后果是 fork 一个 20 MB 起的 Node 进程去问一个参数问题，
    /// 而且报回来的错是「Plugin xxx is not running」—— 指向错的地方。
    #[test]
    fn read_exec_target_requires_both_fields() {
        // 正常形态（旧实现 `{ pluginId, action, params }`）
        assert_eq!(
            read_exec_target(&json!({ "pluginId": "abc", "action": "sendMessage" })),
            Some(("abc".to_string(), "sendMessage".to_string()))
        );

        // 缺 pluginId / 缺 action / 空串 / 纯空白 —— 都必须判无
        assert_eq!(read_exec_target(&json!({ "action": "sendMessage" })), None);
        assert_eq!(read_exec_target(&json!({ "pluginId": "abc" })), None);
        assert_eq!(
            read_exec_target(&json!({ "pluginId": "", "action": "sendMessage" })),
            None
        );
        assert_eq!(
            read_exec_target(&json!({ "pluginId": "  ", "action": "sendMessage" })),
            None
        );
        assert_eq!(read_exec_target(&json!({})), None);
        assert_eq!(read_exec_target(&JsonValue::Null), None);

        // 首尾空白要吃掉：payload 里混进空格时不该被当成另一个插件 id 去查
        assert_eq!(
            read_exec_target(&json!({ "pluginId": " abc ", "action": " listGroups " })),
            Some(("abc".to_string(), "listGroups".to_string()))
        );
    }

    /// 回归闸：`read_id` 漏掉裸字符串会让 `plugin:start/stop/status` 一律「缺 id」，
    /// 而且**不报错**（T-150 步骤 3 真实踩过）。旧实现的注册签名是
    /// `registerChannelMessagePackHandler<string>('plugin:start', async (id) => …)`，
    /// 渲染层传的就是裸字符串。
    #[test]
    fn read_id_accepts_bare_string_object_and_wrapped() {
        // ① 裸字符串 —— 旧实现的真实形态
        assert_eq!(
            read_id(&MpValue::from("LqCD5uQB9EQXgQKYfbT4I")).as_deref(),
            Some("LqCD5uQB9EQXgQKYfbT4I")
        );

        // ② `{ id }`
        assert_eq!(
            read_id(&MpValue::Map(vec![(
                MpValue::from("id"),
                MpValue::from("abc")
            )]))
            .as_deref(),
            Some("abc")
        );

        // ③ `{ value }` —— `call_worker_mp` 对标量的兜底包装
        assert_eq!(
            read_id(&MpValue::Map(vec![(
                MpValue::from("value"),
                MpValue::from("abc")
            )]))
            .as_deref(),
            Some("abc")
        );

        // ④ 空串 / Nil 都当没有，不能当成一个 id 去启动
        assert_eq!(read_id(&MpValue::Nil), None);
        assert_eq!(read_id(&MpValue::from("")), None);
        assert_eq!(
            read_id(&MpValue::Map(vec![(
                MpValue::from("id"),
                MpValue::from("")
            )])),
            None
        );
    }

    /// 回归闸：`read_install_id` 认错形态 ⇒ 轮询回「无效或已过期的安装会话」，
    /// 那句话是 sidecar 对「Map 里没这个 key」的回应，看着像过期，实际是参数没接上。
    #[test]
    fn read_install_id_accepts_bare_string_and_wrappers() {
        // ① 裸字符串 —— 渲染层真实形态（`plugin-panel-qr.tsx:235-238`）
        assert_eq!(
            read_install_id(&MpValue::from("inst-1")).as_deref(),
            Some("inst-1")
        );

        // ② 三种对象包装
        for key in ["installId", "id", "value"] {
            assert_eq!(
                read_install_id(&MpValue::Map(vec![(
                    MpValue::from(key),
                    MpValue::from("inst-1")
                )]))
                .as_deref(),
                Some("inst-1"),
                "key={key} 应能取到 installId"
            );
        }

        // ③ 首尾空白吃掉
        assert_eq!(
            read_install_id(&MpValue::from("  inst-1 ")).as_deref(),
            Some("inst-1")
        );

        // ④ 空串 / Nil / 空对象 —— 一律判无，壳侧直接回错误，不拉 sidecar
        assert_eq!(read_install_id(&MpValue::from("")), None);
        assert_eq!(read_install_id(&MpValue::Nil), None);
        assert_eq!(read_install_id(&MpValue::Map(vec![])), None);
        assert_eq!(
            read_install_id(&MpValue::Map(vec![(
                MpValue::from("installId"),
                MpValue::from("   ")
            )])),
            None
        );
    }

    /// 回归闸：`is_channel_tool` 的分界线（T-160）。
    ///
    /// 这条判据同时决定「反向请求是被转发给 sidecar」还是「回一句
    /// Tauri 壳尚未实现」—— 判宽了会把 `install-*` 误送进渠道工具分发器，
    /// 判窄了 agent 的媒体发送工具会永久失败。两种都只在真机跑渠道时才暴露。
    #[test]
    fn is_channel_tool_covers_media_and_bitable_but_not_install() {
        // ① 14 条该走的
        for method in [
            "plugin:feishu:send-image",
            "plugin:feishu:send-file",
            "plugin:feishu:send-mention",
            "plugin:feishu:send-urgent",
            "plugin:feishu:list-members",
            "plugin:feishu:bitable:list-apps",
            "plugin:feishu:bitable:list-tables",
            "plugin:feishu:bitable:list-fields",
            "plugin:feishu:bitable:get-records",
            "plugin:feishu:bitable:create-records",
            "plugin:feishu:bitable:update-records",
            "plugin:feishu:bitable:delete-records",
            "plugin:weixin:send-image",
            "plugin:weixin:send-file",
        ] {
            assert!(is_channel_tool(method), "{method} 应判为渠道工具");
        }

        // ② 扫码绑定有壳侧专门实现，不能落进渠道分发器
        assert!(!is_channel_tool("plugin:feishu:install-start"));
        assert!(!is_channel_tool("plugin:feishu:install-poll"));

        // ③ 配置层与回复出口不归它管
        for method in ["plugin:list", "plugin:exec", "plugin:status"] {
            assert!(!is_channel_tool(method), "{method} 不该判为渠道工具");
        }

        // ④ 微信登录（T-183 已补）：`channel::handle` 里有专门分支做 sessionKey
        // 校验，但**这里仍然判为渠道工具** —— 反向入口（worker 里的 agent 工具）
        // 走 `reverse.rs:266` 的同一个判据，转发方法名 `plugin/weixin/login-start`
        // 与 sidecar 注册名一致。判成 false 会让反向那条路掉进「尚未实现」。
        assert!(is_channel_tool("plugin:weixin:login-start"));
        assert!(is_channel_tool("plugin:weixin:login-wait"));
    }

    /// 回归闸：`is_extension_js_channel` 得认两种写法（T-389）。
    ///
    /// 渲染层里安装那三条写巧号、浏览器半加载写斜杠（`client-plugin-boot.ts:51`）。
    /// 只判巧号时斜杠形态会落到兜底：被猜成同名方法发给 worker，
    /// worker 零注册，报「壳侧没有实现」—— 而 sidecar 里真的登记了。
    #[test]
    fn is_extension_js_channel_accepts_both_colon_and_slash() {
        // ① 安装三条：巧号
        assert!(is_extension_js_channel("extension-js:install-from-spec"));
        assert!(is_extension_js_channel("extension-js:install-cancel"));
        // ② 运行时三条：紧接的斜杠写法也得认
        assert!(is_extension_js_channel("extension-js/client-bundle"));
        assert!(is_extension_js_channel("extension-js/list-tools"));
        // ③ 不能把别的域吃进来
        for channel in ["extension:list", "plugin:list", "plugin:feishu:send-image", "extension-jsx/a"] {
            assert!(!is_extension_js_channel(channel), "{channel} 不属于扩展 JS 域");
        }
    }
