    use super::*;

    fn provider(id: &str, api_key: &str, base_url: &str, models: JsonValue) -> JsonValue {
        json!({
            "id": id,
            "name": format!("{id}-name"),
            "apiKey": api_key,
            "baseUrl": base_url,
            "models": models,
        })
    }

    #[test]
    fn host_of_strips_scheme_port_and_path() {
        assert_eq!(host_of("https://api.openai.com/v1"), "api.openai.com");
        assert_eq!(host_of("https://API.OpenAI.com:8443/x"), "api.openai.com");
        assert_eq!(host_of("http://127.0.0.1:11434/v1"), "127.0.0.1");
        // 用户信息不能算进 host
        assert_eq!(host_of("https://user:pw@open.bigmodel.cn/x"), "open.bigmodel.cn");
        // 没有 scheme 也要能解
        assert_eq!(host_of("api.openai.com/v1"), "api.openai.com");
    }

    #[test]
    fn skips_providers_without_api_key() {
        let providers = vec![
            provider("nokey", "", "https://api.openai.com/v1", json!([])),
            provider("has", "sk-1", "https://api.openai.com/v1", json!([])),
        ];
        // active 指向没 key 的那家，必须往后找，不能报「配不到」
        let endpoint = resolve_endpoint(&providers, "nokey", "").expect("应回落到有 key 的服务商");
        assert_eq!(endpoint.model, "gpt-image-1");
        assert_eq!(endpoint.api_key, "sk-1");
        assert!(endpoint.official_openai);
    }

    #[test]
    fn prefers_declared_image_model_over_known_host_default() {
        let providers = vec![provider(
            "zhipu",
            "sk-1",
            "https://open.bigmodel.cn/api/paas/v4",
            json!([
                { "id": "glm-4", "category": "text" },
                { "id": "cogview-4", "category": "image" }
            ]),
        )];
        let endpoint = resolve_endpoint(&providers, "zhipu", "").expect("应解析到 zhipu");
        assert_eq!(endpoint.model, "cogview-4");
        // 兼容端点不算官方 OpenAI —— 多发的 quality/style/n 会被拒
        assert!(!endpoint.official_openai);
    }

    #[test]
    fn requested_model_must_be_declared_when_no_image_model_exists() {
        // 声明了 text 模型，没有 image 模型 ⇒ 用请求里的 model 兜底
        let providers = vec![provider(
            "custom",
            "sk-1",
            "https://example.com/v1",
            json!([{ "id": "glm-4", "category": "text" }]),
        )];
        let endpoint = resolve_endpoint(&providers, "custom", "my-image").expect("应解析");
        assert_eq!(endpoint.model, "my-image");
    }

    #[test]
    fn returns_none_when_no_provider_can_generate_images() {
        let providers = vec![provider(
            "custom",
            "sk-1",
            "https://example.com/v1",
            json!([{ "id": "glm-4", "category": "text" }]),
        )];
        // 没有 known host、没有声明图片模型、调用方也没指定 ⇒ 无解
        assert!(resolve_endpoint(&providers, "custom", "").is_none());
    }

    #[test]
    fn explicit_route_errors_instead_of_falling_back() {
        let providers = vec![provider(
            "zhipu",
            "sk-1",
            "https://open.bigmodel.cn/api/paas/v4",
            json!([{ "id": "cogview-4", "category": "image" }]),
        )];

        // 服务商没了
        let err = resolve_explicit(&providers, "gone", "cogview-4").unwrap_err();
        assert!(err.contains("provider 'gone' no longer exists"), "{err}");

        // 模型没了
        let err = resolve_explicit(&providers, "zhipu", "cogview-9").unwrap_err();
        assert!(err.contains("model 'cogview-9' no longer exists"), "{err}");

        // 正常命中
        let endpoint = resolve_explicit(&providers, "zhipu", "cogview-4")
            .expect("不该报错")
            .expect("应解析出端点");
        assert_eq!(endpoint.model, "cogview-4");
    }

    #[test]
    fn explicit_route_rejects_provider_without_api_key() {
        let providers = vec![provider(
            "zhipu",
            "",
            "https://open.bigmodel.cn/api/paas/v4",
            json!([{ "id": "cogview-4", "category": "image" }]),
        )];
        let err = resolve_explicit(&providers, "zhipu", "cogview-4").unwrap_err();
        assert!(err.contains("has no API key"), "{err}");
    }

    #[test]
    fn summarizes_json_and_html_errors() {
        assert_eq!(summarize_api_error(""), "no response body");
        assert_eq!(
            summarize_api_error("<html>502</html>"),
            "provider returned a non-JSON error page"
        );
        assert_eq!(
            summarize_api_error(r#"{"error":{"message":"quota exceeded"}}"#),
            "quota exceeded"
        );
        assert_eq!(
            summarize_api_error(r#"{"error":"bad key"}"#),
            "bad key"
        );
        assert_eq!(
            summarize_api_error(r#"{"message":"nope"}"#),
            "nope"
        );
        let long = "x".repeat(400);
        let summary = summarize_api_error(&long);
        assert_eq!(summary.chars().count(), 301);
        assert!(summary.ends_with('…'));
    }

    /// 端到端：读 provider store → 发请求 → 解响应。
    ///
    /// 用本地 mock server 而不是真 key：这样才能断言**请求体形状**（兼容端点
    /// 不能带 `quality` / `style` / `n`）和 `Authorization` 头，又不依赖外面
    /// 的额度和网络。真 key 那条路只在真机验，形状对齐靠这条守着。
    #[test]
    fn posts_compatible_body_and_parses_images() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("mock server 起不来");
        let port = listener.local_addr().unwrap().port();

        let captured = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let captured_in_server = std::sync::Arc::clone(&captured);
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("没收到连接");

            // 先读到头结束，再按 content-length 读完 body —— 只读到 `\r\n\r\n`
            // 会漏掉请求体，断言请求体时就抓瞎。
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let header_end = loop {
                let n = stream.read(&mut chunk).expect("读请求失败");
                if n == 0 {
                    break raw.len();
                }
                raw.extend_from_slice(&chunk[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };

            let head = String::from_utf8_lossy(&raw[..header_end]).to_ascii_lowercase();
            let content_length = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .and_then(|value| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            while raw.len() < header_end + content_length {
                let n = stream.read(&mut chunk).expect("读 body 失败");
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&chunk[..n]);
            }

            *captured_in_server.lock().unwrap() =
                String::from_utf8_lossy(&raw).to_string();

            let body = r#"{"data":[{"url":"https://example.com/1.png","revised_prompt":"一只猫，油彩"}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).expect("回响应失败");
            stream.flush().ok();
        });

        // ── 造一份 provider store ──
        let dir = std::env::temp_dir().join(format!(
            "wishful-image-gen-test-{}",
            std::process::id()
        ));
        let provider_dir = dir.join("ai-provider");
        std::fs::create_dir_all(&provider_dir).expect("建目录失败");
        std::fs::write(
            provider_dir.join("index.json"),
            r#"{"providerIds":["local"],"state":{"activeProviderId":"local"},"version":1}"#,
        )
        .unwrap();
        std::fs::write(
            provider_dir.join("provider-local.json"),
            format!(
                r#"{{"id":"local","name":"Local","apiKey":"sk-test","baseUrl":"http://127.0.0.1:{port}/v1","models":[{{"id":"cogview-4","category":"image"}}]}}"#
            ),
        )
        .unwrap();

        let args = json!({
            "prompt": "一只猫",
            "count": 2,
            "quality": "hd",
            "style": "vivid",
        });
        let result = tauri::async_runtime::block_on(generate(&dir, &args));
        server.join().expect("mock server 线程挂了");
        let _ = std::fs::remove_dir_all(&dir);

        // ── 断言响应 ──
        assert_eq!(result.get("success").and_then(JsonValue::as_bool), Some(true), "{result}");
        let images = result.get("images").and_then(JsonValue::as_array).expect("缺 images");
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].get("url").and_then(JsonValue::as_str), Some("https://example.com/1.png"));
        assert_eq!(
            images[0].get("revised_prompt").and_then(JsonValue::as_str),
            Some("一只猫，油彩")
        );

        // ── 断言请求 ──
        let request = captured.lock().unwrap().clone();
        let (headers, body) = request.split_once("\r\n\r\n").expect("请求没有 body");
        let headers_lower = headers.to_ascii_lowercase();
        assert!(headers_lower.starts_with("post /v1/images/generations"), "{headers}");
        assert!(
            headers_lower.contains("authorization: bearer sk-test"),
            "Authorization 头不对：{headers}"
        );

        let body: JsonValue = serde_json::from_str(body).expect("请求体不是 JSON");
        assert_eq!(body.get("model").and_then(JsonValue::as_str), Some("cogview-4"));
        assert_eq!(body.get("prompt").and_then(JsonValue::as_str), Some("一只猫"));
        assert_eq!(body.get("size").and_then(JsonValue::as_str), Some("1024x1024"));
        // 兼容端点：这三个 OpenAI 专有字段必须**不在**请求体里，
        // 带了会让上游 400，看起来像「这家不支持生图」。
        assert!(body.get("quality").is_none(), "兼容端点不该带 quality：{body}");
        assert!(body.get("style").is_none(), "兼容端点不该带 style：{body}");
        assert!(body.get("n").is_none(), "兼容端点不该带 n：{body}");
    }

    /// 上游 401 要把 message 抽出来，而不是把整段 JSON 甩给用户。
    #[test]
    fn reports_upstream_error_message() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("mock server 起不来");
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("没收到连接");
            // 请求体不用读全 —— 回完 401 就 close，reqwest 那边能拿到完整响应。
            let mut chunk = [0u8; 4096];
            let _ = stream.read(&mut chunk);
            let body = r#"{"error":{"message":"Incorrect API key provided"}}"#;
            let response = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).expect("回响应失败");
            stream.flush().ok();
        });

        let dir = std::env::temp_dir().join(format!(
            "wishful-image-gen-401-{}",
            std::process::id()
        ));
        let provider_dir = dir.join("ai-provider");
        std::fs::create_dir_all(&provider_dir).expect("建目录失败");
        std::fs::write(
            provider_dir.join("index.json"),
            r#"{"providerIds":["local"],"state":{"activeProviderId":"local"},"version":1}"#,
        )
        .unwrap();
        std::fs::write(
            provider_dir.join("provider-local.json"),
            format!(
                r#"{{"id":"local","name":"Local","apiKey":"sk-bad","baseUrl":"http://127.0.0.1:{port}/v1","models":[{{"id":"cogview-4","category":"image"}}]}}"#
            ),
        )
        .unwrap();

        let result = tauri::async_runtime::block_on(generate(&dir, &json!({ "prompt": "猫" })));
        server.join().expect("mock server 线程挂了");
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(result.get("success").and_then(JsonValue::as_bool), Some(false));
        let error = result.get("error").and_then(JsonValue::as_str).unwrap_or_default();
        assert!(error.contains("HTTP 401"), "{error}");
        assert!(error.contains("via Local"), "错误文案要带服务商名：{error}");
        assert!(error.contains("Incorrect API key provided"), "要把上游 message 抽出来：{error}");
    }
