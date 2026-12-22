use super::*;
use serde_json::json;

fn response_of(result: Result<JsonValue, String>) -> Response<Vec<u8>> {
    classify_sidecar_result(result).into_response()
}

fn payload(value: JsonValue) -> Result<JsonValue, String> {
    Ok(value)
}

fn header_of(response: &Response<Vec<u8>>, name: &str) -> Option<String> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

#[test]
fn normalize_matches_tauri_get_asset() {
    assert_eq!(normalize_asset_path("/index.html".into()).as_deref(), Some("index.html"));
    assert_eq!(normalize_asset_path("/%E4%B8%AD.js".into()).as_deref(), Some("中.js"));
    // %FF 非法 UTF-8：必须 lossy（与 get_for_scheme 内部 decode_utf8_lossy 一致）
    assert_eq!(normalize_asset_path("/%FF.js".into()).as_deref(), Some("\u{FFFD}.js"));
    // 末尾 / 只 pop 一个；空路径回落 index.html
    assert_eq!(normalize_asset_path("/assets/".into()).as_deref(), Some("assets"));
    assert_eq!(normalize_asset_path("/".into()).as_deref(), Some("index.html"));
    assert_eq!(normalize_asset_path(String::new()).as_deref(), Some("index.html"));
    // 含 `..` 段一律不认（含编码形态）
    assert_eq!(normalize_asset_path("/../secret".into()), None);
    assert_eq!(normalize_asset_path("/%2e%2e/secret".into()), None);
    assert_eq!(normalize_asset_path("/assets/..%5C..%5Csecret".into()), None);
}

#[test]
fn normalize_rejects_backslash_and_unsafe_segments() {
    // 反斜杠可造出 Windows Prefix（UNC / 设备命名空间）：dev 下不能越出 dist-renderer 根
    assert_eq!(normalize_asset_path("/%5C%5Cserver%5Cshare%5Cx".into()), None);
    assert_eq!(normalize_asset_path("/%5C%5C.%5Cpipe%5Cx".into()), None);
    // `.. `（段尾空格，Win32 会裁掉）与多前导斜杠（空段 / RootDir）
    assert_eq!(normalize_asset_path("/..%20/x".into()), None);
    assert_eq!(normalize_asset_path("//index.html".into()), None);
    assert_eq!(normalize_asset_path("//assets/app.js".into()), None);
    // 冒号与段尾点 / 空格
    assert_eq!(normalize_asset_path("/C:/Windows/win.ini".into()), None);
    assert_eq!(normalize_asset_path("/assets/app.js.".into()), None);
    assert_eq!(normalize_asset_path("/assets/app.js%20".into()), None);
}

#[test]
fn embedded_keys_reject_unknown_route() {
    let keys: HashSet<String> = ["/index.html", "/assets/app.js", "/clipboard.html"]
        .into_iter()
        .map(String::from)
        .collect();
    assert!(has_embedded_asset(&keys, "index.html"));
    assert!(has_embedded_asset(&keys, "assets/app.js"));
    let unknown = normalize_asset_path("/definitely-not-a-route".into()).expect("应能归一");
    assert_eq!(unknown, "definitely-not-a-route");
    assert!(!has_embedded_asset(&keys, &unknown));
    // 防 `{path}.html` 之类的回退：键集合只认精确项
    assert!(!has_embedded_asset(&keys, "index.html.html"));
}

#[test]
fn unavailable_maps_to_503_plain_text() {
    let body = json!({ "success": false, "unavailable": true, "error": "扩展 x 未启用" });
    let resp = response_of(payload(body));
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(header_of(&resp, "content-type").as_deref(), Some("text/plain"));
    assert!(String::from_utf8_lossy(resp.body()).contains("扩展 x 未启用"));
}

#[test]
fn ensure_and_invoke_failure_map_to_unavailable_503() {
    // runtime_extension_js_tool 对 ensure 失败 / live.invoke 失败都回 `{ error, unavailable: true }`
    for message in [
        "扩展运行时进程起不来：未准备 Node 运行时",
        "extension-js/http 失败（sidecar）：调用超时",
    ] {
        let outcome = classify_sidecar_result(Ok(json!({ "error": message, "unavailable": true })));
        assert!(outcome.is_unavailable(), "应判定为 unavailable：{message}");
        let resp = outcome.into_response();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(header_of(&resp, "content-type").as_deref(), Some("text/plain"));
        assert!(String::from_utf8_lossy(resp.body()).contains(message));
    }
}

#[test]
fn not_found_maps_to_404_plain_text() {
    let resp = response_of(payload(json!({ "success": true, "notFound": true })));
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    assert_eq!(header_of(&resp, "content-type").as_deref(), Some("text/plain"));
}

#[test]
fn status_body_headers_and_filters() {
    let resp = response_of(payload(json!({
        "success": false,
        "status": 404,
        "headers": {
            "content-type": "application/json",
            "content-length": "999",
            "content-encoding": "gzip",
            "connection": "close",
            "transfer-encoding": "chunked",
            "x-plugin": "yes"
        },
        "body": "{\"error\":\"nope\"}"
    })));
    assert_eq!(resp.status(), StatusCode::from_u16(404).unwrap());
    assert_eq!(resp.body().as_slice(), b"{\"error\":\"nope\"}");
    assert_eq!(header_of(&resp, "content-type").as_deref(), Some("application/json"));
    assert_eq!(header_of(&resp, "x-plugin").as_deref(), Some("yes"));
    assert_eq!(header_of(&resp, "cache-control").as_deref(), Some("no-store"));
    assert_eq!(
        header_of(&resp, "content-length").and_then(|v| v.parse::<usize>().ok()),
        Some(resp.body().len())
    );
    for dropped in ["content-encoding", "connection", "transfer-encoding"] {
        assert!(resp.headers().get(dropped).is_none(), "{dropped} 应被滤掉");
    }
}

#[test]
fn body_base64_wins_and_cache_control_kept() {
    let resp = response_of(payload(json!({
        "success": true,
        "status": 200,
        "headers": { "cache-control": "public, max-age=60", "content-type": "image/png" },
        "body": "",
        "bodyBase64": "aGVsbG8="
    })));
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.body().as_slice(), b"hello");
    assert_eq!(header_of(&resp, "cache-control").as_deref(), Some("public, max-age=60"));
    assert_eq!(header_of(&resp, "content-type").as_deref(), Some("image/png"));
}

#[test]
fn contract_violation_and_call_failure_map_to_502_and_503() {
    // 契约外 `{success:false,error}`（如缺 url）→ 502 纯文本
    let resp = response_of(payload(json!({ "success": false, "error": "缺 url" })));
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(header_of(&resp, "content-type").as_deref(), Some("text/plain"));
    assert!(String::from_utf8_lossy(resp.body()).contains("缺 url"));
    // 调用 Err / 超时 → 503 纯文本，且不算 unavailable（GET/HEAD 不重试）
    let outcome = classify_sidecar_result(Err("sidecar 超时: extension-js/http".to_string()));
    assert!(!outcome.is_unavailable());
    let resp = outcome.into_response();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(header_of(&resp, "content-type").as_deref(), Some("text/plain"));
}

#[test]
fn sidecar_params_carry_url_query_headers_and_body_rules() {
    let post = Request::builder()
        .method("POST")
        .uri("wishful://localhost/plugins/x/run?a=1&b=2")
        .header("content-type", "application/json")
        .body(b"{\"ok\":true}".to_vec())
        .unwrap();
    let params = crate::bridge::mp_to_json(&build_sidecar_params(&post));
    assert_eq!(params["url"], "/plugins/x/run?a=1&b=2");
    assert_eq!(params["method"], "POST");
    assert_eq!(params["headers"]["content-type"], "application/json");
    assert_eq!(params["body"], "{\"ok\":true}");

    let get = Request::builder()
        .method("GET")
        .uri("wishful://localhost/api/x")
        .body(Vec::new())
        .unwrap();
    let params = crate::bridge::mp_to_json(&build_sidecar_params(&get));
    assert_eq!(params["url"], "/api/x");
    assert!(params.get("body").is_none());
}

#[test]
fn origin_boundary_only_allows_app_page() {
    // 缺 Origin：放行（同源导航 / <img> 等不带 Origin 的请求）
    assert!(origin_allowed(None));
    // 我方页面（两模式同为 http://wishful.localhost；https 也认）
    assert!(origin_allowed(Some(b"http://wishful.localhost")));
    assert!(origin_allowed(Some(b"https://wishful.localhost")));
    assert!(origin_allowed(Some(b"  HTTP://Wishful.Localhost " )));
    // 其余一律拒：外部网页、后缀域、沙箱 iframe 的 null、旧壳 origin、非 UTF-8
    for bad in [
        "http://evil.com",
        "http://wishful.localhost.evil.com",
        "https://wishful.localhost.evil.com",
        "null",
        "http://tauri.localhost",
        "http://127.0.0.1:5273",
        "file://",
        "",
    ] {
        assert!(!origin_allowed(Some(bad.as_bytes())), "应拒：{bad}");
    }
    assert!(!origin_allowed(Some(&[0xff, 0xfe])));
}

#[test]
fn sender_boundary_requires_origin_header() {
    // T-670：缺 Origin 也拒（与 T-669 的 origin_allowed 不同）
    assert!(!sender_allowed(None));
    // 我方页面放行
    assert!(sender_allowed(Some(b"http://wishful.localhost")));
    assert!(sender_allowed(Some(b"https://wishful.localhost")));
    assert!(sender_allowed(Some(b"  HTTP://Wishful.Localhost ")));
    // 其余一律拒
    for bad in [
        "http://evil.com",
        "http://wishful.localhost.evil.com",
        "https://wishful.localhost.evil.com",
        "null",
        "http://tauri.localhost",
        "http://127.0.0.1:5273",
        "file://",
        "",
        "https://127.0.0.1",
    ] {
        assert!(!sender_allowed(Some(bad.as_bytes())), "应拒：{bad}");
    }
    assert!(!sender_allowed(Some(&[0xff, 0xfe])));
}

#[test]
fn page_url_points_at_wishful_localhost() {
    match page_url("clipboard.html") {
        tauri::WebviewUrl::CustomProtocol(url) => {
            assert_eq!(url.as_str(), "wishful://localhost/clipboard.html");
            assert_eq!(url.host_str(), Some("localhost"));
        }
        other => panic!("期望 CustomProtocol，得到 {other:?}"),
    }
}

/// T-690：主页面挂根路径 `/`（与上游 dsh web 宿主一致），插件把 `location.pathname`
/// 当挂载前缀时才不会拼出 `/index.html/...`。
#[test]
fn page_url_empty_entry_is_site_root() {
    match page_url("") {
        tauri::WebviewUrl::CustomProtocol(url) => {
            assert_eq!(url.as_str(), "wishful://localhost/");
            assert_eq!(url.host_str(), Some("localhost"));
        }
        other => panic!("期望 CustomProtocol，得到 {other:?}"),
    }
}
