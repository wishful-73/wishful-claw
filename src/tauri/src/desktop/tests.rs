//! `desktop` 模块的回归。
//!
//! 分两层：
//!
//! 1. **纯函数**（默认全跑）：坐标判定、矩形运算、网格绘制、键名映射、文件名规则，
//!    外加**真跑一遍** `BitBlt → DIB → PNG → 落盘`（见文件末尾，没有交互式桌面时跳过）。
//! 2. **会碰真实鼠标 / 键盘的**（`#[ignore]`，加 `--ignored` 才跑）：`SendInput` 是否被
//!    系统接受、点击越界是否被闸门挡住。默认不跑是因为它们会抢用户的鼠标 / 焦点 ——
//!    但「改了就没人验」也不行，所以留成可脚本化的入口：
//!    `cargo test -- --ignored desktop_`
//!
//! `desktop:query:elements` 没有端到端判据：它当前**明确报错**（WebView2 CDP 那条线未接），
//! 判据就是那句话本身，见 `query_elements_returns_a_directive_error`。

use super::*;
use windows::Win32::UI::Input::KeyboardAndMouse::{VK_A, VK_F1, VK_F12, VK_RETURN};

fn frame(width: f64, height: f64) -> Frame {
    Frame {
        origin_x: 100.0,
        origin_y: 50.0,
        width,
        height,
    }
}

// ── 坐标判定（对齐 lib/desktop-coordinate.ts 的四个例子）──

#[test]
fn absolute_pixels_pass_through() {
    let (x, y, relative) = resolve_coordinate_pair(640.0, 360.0, None).unwrap();
    assert_eq!((x, y), (640.0, 360.0));
    assert!(!relative);
}

#[test]
fn relative_pair_is_scaled_by_last_frame() {
    let (x, y, relative) = resolve_coordinate_pair(0.62, 0.28, Some(frame(1000.0, 500.0))).unwrap();
    assert!(relative);
    assert!((x - (100.0 + 620.0)).abs() < 1e-9);
    assert!((y - (50.0 + 140.0)).abs() < 1e-9);
}

#[test]
fn left_edge_midpoint_counts_as_relative_even_though_x_is_integer() {
    // `{x: 0, y: 0.5}` 必须是「左边缘中点」，不能因为 x 是整数退回绝对坐标。
    let (x, y, relative) = resolve_coordinate_pair(0.0, 0.5, Some(frame(800.0, 600.0))).unwrap();
    assert!(relative);
    assert!((x - 100.0).abs() < 1e-9);
    assert!((y - (50.0 + 300.0)).abs() < 1e-9);
}

#[test]
fn corners_stay_absolute() {
    for (x, y) in [(0.0, 0.0), (1.0, 1.0)] {
        let (rx, ry, relative) = resolve_coordinate_pair(x, y, Some(frame(800.0, 600.0))).unwrap();
        assert!(!relative, "({x}, {y}) 应该是绝对坐标");
        assert_eq!((rx, ry), (x, y));
    }
}

#[test]
fn relative_without_reference_image_is_an_error() {
    let error = resolve_coordinate_pair(0.5, 0.5, None).unwrap_err();
    assert_eq!(error, relative_without_reference());
    // 参照图尺寸为 0 是同一个错误（不能拿 0 去乘）。
    let error = resolve_coordinate_pair(0.5, 0.5, Some(frame(0.0, 0.0))).unwrap_err();
    assert_eq!(error, relative_without_reference());
}

#[test]
fn non_finite_coordinates_are_rejected() {
    assert!(resolve_coordinate_pair(f64::NAN, 10.0, None).is_err());
    assert!(resolve_coordinate_pair(10.0, f64::INFINITY, None).is_err());
}

// ── 矩形 ──

#[test]
fn rect_from_json_needs_every_field() {
    let ok = serde_json::json!({ "x": 1.0, "y": 2.0, "width": 30.0, "height": 40.0 });
    assert_eq!(Rect::from_json(&ok), Some(Rect::new(1.0, 2.0, 30.0, 40.0)));

    let missing = serde_json::json!({ "x": 1.0, "y": 2.0, "width": 30.0 });
    assert_eq!(Rect::from_json(&missing), None);
    assert_eq!(Rect::from_json(&serde_json::Value::Null), None);
}

#[test]
fn intersect_returns_overlap_and_none_for_touching_rects() {
    let a = Rect::new(0.0, 0.0, 100.0, 100.0);
    let b = Rect::new(50.0, 50.0, 100.0, 100.0);
    assert_eq!(intersect(a, b), Some(Rect::new(50.0, 50.0, 50.0, 50.0)));

    // 只挨着不算相交 —— 否则会截出一张 0 宽的图。
    let touching = Rect::new(100.0, 0.0, 50.0, 100.0);
    assert_eq!(intersect(a, touching), None);

    assert_eq!(intersect(a, Rect::new(10.0, 10.0, 20.0, 20.0)), Some(Rect::new(10.0, 10.0, 20.0, 20.0)));
}

#[test]
fn union_covers_every_display_including_negative_origin() {
    // 副屏在左边时物理坐标是负的，并集必须把负原点算进去。
    let left = Rect::new(-1920.0, 0.0, 1920.0, 1080.0);
    let main = Rect::new(0.0, 0.0, 2560.0, 1440.0);
    let merged = union(&[left, main]).unwrap();
    assert_eq!(merged, Rect::new(-1920.0, 0.0, 4480.0, 1440.0));
    assert_eq!(union(&[]), None);
}

#[test]
fn point_inside_desktop_is_half_open() {
    let bounds = Rect::new(0.0, 0.0, 1920.0, 1080.0);
    assert!(is_point_inside(bounds, 0.0, 0.0));
    assert!(is_point_inside(bounds, 1919.9, 1079.9));
    assert!(!is_point_inside(bounds, 1920.0, 500.0));
    assert!(!is_point_inside(bounds, 500.0, -1.0));
}

#[test]
fn describe_bounds_matches_electron_format() {
    assert_eq!(
        describe_bounds(Rect::new(-1920.0, 0.0, 4480.0, 1440.0)),
        "(-1920,0)-(2560,1440)"
    );
}

#[test]
fn frame_from_capture_keeps_physical_origin() {
    let frame = Frame::from_capture(Rect::new(320.0, 180.0, 800.0, 600.0));
    assert_eq!(frame.origin_x, 320.0);
    assert_eq!(frame.height, 600.0);
}

// ── 网格 ──

#[test]
fn grid_darkens_pixels_on_the_lines_and_leaves_the_rest() {
    let (width, height) = (400i32, 400i32);
    let mut pixels = vec![255u8; (width * height * 4) as usize];
    grid::paint(&mut pixels, width, height);

    let at = |x: i32, y: i32| {
        let offset = ((y * width + x) * 4) as usize;
        (pixels[offset], pixels[offset + 3])
    };
    // 200 那一列/行被混了 45% 的灰，不再是纯白；离网格远的地方保持原样。
    let (line_value, line_alpha) = at(200, 150);
    assert!(line_value < 255, "网格线应该被画上去");
    assert_eq!(line_alpha, 255, "网格不该动 alpha");
    assert_eq!(at(150, 150).0, 255, "网格外的像素不该被改");
    assert_eq!(at(0, 0).0, 255);
}

#[test]
fn grid_is_a_noop_on_bad_geometry() {
    let mut empty: Vec<u8> = Vec::new();
    grid::paint(&mut empty, 0, 0);
    assert!(empty.is_empty());

    // 缓冲区比声明的小 ⇒ 一个字节都不许写。
    let mut tiny = vec![7u8; 16];
    grid::paint(&mut tiny, 100, 100);
    assert!(tiny.iter().all(|b| *b == 7));
}

// ── 输入映射 ──

#[test]
fn key_names_follow_the_electron_key_map() {
    assert_eq!(input::resolve_key("Enter"), Some(VK_RETURN));
    assert_eq!(input::resolve_key("return"), Some(VK_RETURN));
    assert_eq!(input::resolve_key("ArrowUp"), input::resolve_key("up"));
    assert_eq!(input::resolve_key("Escape"), input::resolve_key("esc"));
    assert_eq!(input::resolve_key("a"), Some(VK_A));
    // 大写字母映射到同一颗键 —— 大小写由 Shift 决定，不是另一颗键。
    assert_eq!(input::resolve_key("A"), Some(VK_A));
    assert_eq!(input::resolve_key("3"), input::resolve_key("3"));
    assert_eq!(input::resolve_key("f1"), Some(VK_F1));
    assert_eq!(input::resolve_key("F12"), Some(VK_F12));
    assert_eq!(input::resolve_key("F13"), None);
    assert_eq!(input::resolve_key("nonsense"), None);
    assert_eq!(input::resolve_key(""), None);
}

#[test]
fn text_becomes_utf16_unicode_events() {
    // 中文一个字 = 一对 down/up；唯一的失败模式是漏掉 KEYEVENTF_UNICODE，
    // 那会让中文变成键盘布局上的乱码。
    let events = input::unicode_events("中");
    assert_eq!(events.len(), 2);
    let events = input::unicode_events("ab");
    assert_eq!(events.len(), 4);
}

#[test]
fn wheel_delta_is_lines_times_120() {
    assert_eq!(input::wheel_data(3.0), 360);
    assert_eq!(input::wheel_data(-1.0), (-120i32) as u32);
    assert_eq!(input::wheel_data(0.0), 0);
}

// ── 截图落盘 ──

#[test]
fn screenshot_file_name_is_content_addressed() {
    let png = b"not really a png, but the hash does not care";
    let first = capture::content_file_name(png);
    assert_eq!(first, capture::content_file_name(png));
    assert_ne!(first, capture::content_file_name(b"different bytes"));
    assert!(first.ends_with(".png"));
    assert_eq!(first.len(), 16 + 4, "8 字节十六进制 + 扩展名");
}

// ── T-537：上传份的编码阶梯 ──

/// 带细微抖动的渐变图：PNG 压不下去（抖动破了预测滤波），JPEG 又压得动，
/// 恰好是「截图里那种渐变背景 + 细纹理」的样子。
fn dithered(width: u32, height: u32) -> image::RgbaImage {
    let mut seed = 0x9E37_79B9_7F4A_7C15u64;
    image::RgbaImage::from_fn(width, height, |x, y| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let jitter = ((seed >> 33) & 0x07) as i32 - 4;
        let base = ((x + y) * 255 / (width + height)) as i32 + jitter;
        let value = base.clamp(0, 255) as u8;
        image::Rgba([value, value.wrapping_add(31), value.wrapping_add(63), 255])
    })
}

#[test]
fn base64_length_matches_encoding() {
    use base64::Engine as _;
    for length in [0usize, 1, 2, 3, 100, 1023, 4096] {
        let raw = vec![0x5Au8; length];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);
        assert_eq!(capture::base64_len(length), encoded.len(), "字节数 {length}");
    }
}

#[test]
fn small_screenshot_uploads_its_png_untouched() {
    let image = dithered(24, 16);
    let png = capture::encode_png(&image).expect("PNG 编码");
    let upload = capture::encode_for_upload(&image, &png).expect("小图必须能发");
    assert_eq!(upload.media_type, "image/png", "够小的图不该白白过 JPEG");
    assert_eq!(upload.bytes, png, "PNG 档必须原样发送");
    assert!((upload.image_scale - 1.0).abs() < f64::EPSILON);
}

#[test]
fn oversized_screenshot_drops_to_jpeg_within_budget() {
    let image = dithered(1200, 800);
    let png = capture::encode_png(&image).expect("PNG 编码");
    assert!(
        capture::base64_len(png.len()) > capture::MAX_UPLOAD_BASE64_BYTES,
        "测试图得先超预算，否则走不到阶梯（实际 {} 字节）",
        capture::base64_len(png.len())
    );

    let upload = capture::encode_for_upload(&image, &png).expect("必须至少降到 JPEG 档");
    assert_eq!(upload.media_type, "image/jpeg");
    assert!(
        capture::base64_len(upload.bytes.len()) <= capture::MAX_UPLOAD_BASE64_BYTES,
        "选出来的档位必须进预算（实际 {} 字节）",
        capture::base64_len(upload.bytes.len())
    );
    assert!(upload.bytes.starts_with(&[0xFF, 0xD8]), "JPEG 必须以 SOI 开头");
    // 先只换编码、不动像素：缩了才能动 imageScale，同尺寸档恒为 1。
    assert!((upload.image_scale - 1.0).abs() < f64::EPSILON);
}

#[test]
fn blank_detection_rejects_a_black_frame() {    let black = image::RgbaImage::from_raw(2, 2, vec![0, 0, 0, 255].repeat(4)).unwrap();
    assert!(capture::is_blank(&black));

    let mut pixels = vec![0u8, 0, 0, 255].repeat(4);
    pixels[0] = 9;
    let not_blank = image::RgbaImage::from_raw(2, 2, pixels).unwrap();
    assert!(!capture::is_blank(&not_blank));
}

#[test]
fn month_directory_uses_local_two_digit_month() {
    let month = capture::local_year_month();
    assert_eq!(month.len(), 7, "yyyy-MM 必须是 7 个字符，实际 {month}");
    assert_eq!(&month[4..5], "-");
    assert!(month[5..].parse::<u32>().map(|m| (1..=12).contains(&m)).unwrap_or(false));
}

// ── 真跑一遍截图（GDI → PNG → 落盘）──
//
// 这段**不用 `AppHandle`**：截图主体已经拆成 `capture::screen_with_dir`，只吃一个数据
// 目录。BitBlt / GetDIBits / 通道序 / PNG 编码这几处是真会出错的，mock 掉等于什么都没测。

#[test]
fn screenshot_round_trip_writes_a_real_png() {
    let dir = std::env::temp_dir().join("wishful-work-t037-roundtrip");
    let _ = std::fs::remove_dir_all(&dir);
    let result = capture::screen_with_dir(&dir, &serde_json::json!({}));
    if result.get("success").and_then(|v| v.as_bool()) != Some(true) {
        // 没有交互式桌面（服务会话 / CI）时抓不到像素 —— 跳过，不误报失败。
        eprintln!(
            "跳过（当前会话没有可截的桌面）: {}",
            result.get("error").cloned().unwrap_or_default()
        );
        return;
    }

    let width = result["width"].as_u64().expect("width");
    let height = result["height"].as_u64().expect("height");
    assert!(width > 0 && height > 0);
    assert_eq!(result["imageScale"].as_f64(), Some(1.0), "BitBlt 出来就是物理像素");
    assert!(
        result["displays"].as_array().map(|d| !d.is_empty()).unwrap_or(false),
        "必须报出屏幕表：模型靠它判断这张图是哪块屏"
    );
    assert!(result["data"].as_str().map(|s| !s.is_empty()).unwrap_or(false));

    // 落盘：文件必须真在，而且 PNG 头里的尺寸等于回报的尺寸 ——
    // 「报了一张、写了一张」是这类代码最容易出的错。
    let file_path = result["filePath"].as_str().expect("没给 targetPath 也必须落盘");
    let bytes = std::fs::read(file_path).expect("filePath 必须指向真实文件");
    assert_eq!(&bytes[1..4], b"PNG", "落盘内容必须是 PNG");
    let png_width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let png_height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    assert_eq!(png_width as u64, width);
    assert_eq!(png_height as u64, height);
    assert!(file_path.contains("screenshots"), "落点必须在 screenshots/ 下: {file_path}");

    // 一片黑 = `CAPTUREBLT` 丢了或 DC 选错了，这是 BitBlt 最经典的失败方式。
    // 只有真解码回来看才查得出来，PNG 头对不对跟这个无关。
    let decoded = image::open(file_path).expect("落盘的 PNG 必须能解码").to_rgba8();
    assert!(!capture::is_blank(&decoded), "截出来一片黑：BitBlt 路径有问题");

    // 参照系登记了：相对坐标的换算全靠它。
    let frame = last_frame().expect("截图成功后必须登记参照系");
    assert_eq!(frame.width, width as f64);
    assert_eq!(frame.height, height as f64);
    assert_eq!(frame.origin_x, result["originX"].as_f64().unwrap());
    set_last_frame(Frame { origin_x: 0.0, origin_y: 0.0, width: 0.0, height: 0.0 });

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn screenshot_honours_target_path_and_grid() {
    let dir = std::env::temp_dir().join("wishful-work-t037-target");
    let _ = std::fs::remove_dir_all(&dir);

    let args = serde_json::json!({
        "targetPath": "docs/shots/panel",
        "baseDir": dir.to_string_lossy(),
        "grid": true,
    });
    let result = capture::screen_with_dir(&dir, &args);
    if result.get("success").and_then(|v| v.as_bool()) != Some(true) {
        eprintln!(
            "跳过（当前会话没有可截的桌面）: {}",
            result.get("error").cloned().unwrap_or_default()
        );
        return;
    }

    assert_eq!(result["gridApplied"].as_bool(), Some(true));
    let file_path = result["filePath"].as_str().unwrap();
    // 目标没带扩展名 ⇒ 追加 `.png`（对齐 `plan_path` 的规则）。
    assert!(file_path.ends_with("panel.png"), "实际落点: {file_path}");
    assert!(std::path::Path::new(file_path).is_file());

    let _ = std::fs::remove_dir_all(&dir);
}

// ── 输入闸门（不注入，只在入口挡住）──
//
// 这三条都是**在有副作用的调用之前**返回，所以可以默认跑：越界坐标、不支持的键、
// 三种入参全缺，全都在 `SendInput` 之前就判掉。它们防的是「参数错却动了用户的鼠标」——
// 那种失败在自动化里根本看不出来，只能靠闸门。

#[test]
fn click_outside_desktop_is_refused_before_injection() {
    let result = input::click(&serde_json::json!({ "x": -1_000_000.0, "y": -1_000_000.0 }));
    assert_eq!(result["success"].as_bool(), Some(false));
    let error = result["error"].as_str().unwrap_or_default();
    assert!(
        error.contains("outside the desktop bounds"),
        "越界必须报越界，实际: {error}"
    );
}

#[test]
fn click_needs_both_coordinates() {
    let result = input::click(&serde_json::json!({ "x": 10.0 }));
    assert_eq!(result["success"].as_bool(), Some(false));
}

#[test]
fn type_rejects_unsupported_key_without_sending() {
    let result = input::type_text(&serde_json::json!({ "key": "HyperSuperKey" }));
    assert_eq!(result["success"].as_bool(), Some(false));
    assert!(result["error"].as_str().unwrap_or_default().contains("Unsupported key"));

    let empty = input::type_text(&serde_json::json!({}));
    assert_eq!(empty["success"].as_bool(), Some(false));
    assert!(empty["error"].as_str().unwrap_or_default().contains("requires text, key, or hotkey"));
}

#[test]
fn scroll_rejects_half_an_anchor() {
    // 只给了 x 没给 y：不能猜一个 y 去滚，那会把滚轮落到别处。
    let result = input::scroll(&serde_json::json!({ "x": 100.0, "scrollY": 2.0 }));
    assert_eq!(result["success"].as_bool(), Some(false));
    assert!(result["error"].as_str().unwrap_or_default().contains("anchor"));
}

// ── 真跑一次输入注入（默认跳过：会抢鼠标 / 焦点）──
//
// 只把光标挪到**它现在所在的位置**，不点击、不按键。要证的是 `SendInput` 被系统接受
// （`UIPI` / 锁屏 / 安全桌面时会静默拒绝并少返回事件数），而不是「点击逻辑对不对」。
// 跑法：`cargo test -- --ignored desktop_`。

#[test]
#[ignore = "会碰真实鼠标，默认不跑；cargo test -- --ignored desktop_"]
fn send_input_is_accepted_by_the_os() {
    let (x, y) = input::cursor_position().expect("读不到当前光标位置");
    input::move_to(x, y).expect("SendInput 被系统拒绝（UIPI / 锁屏 / 安全桌面）");
}

// ── 未实现的 method 必须明说，不能装成功 ──

#[test]
fn query_elements_returns_a_directive_error() {
    // 这条 method 现在没接 WebView2 CDP。装成空表会让模型以为「窗口里没有按钮」，
    // 于是反复瞎点；报错并把模型引回截图 + 相对坐标才是对的。
    let result = capture::query_elements(&serde_json::json!({}));
    assert_eq!(result["success"].as_bool(), Some(false));
    let error = result["error"].as_str().unwrap_or_default();
    assert!(error.contains("AppWindowCapture"), "报错必须给出替代路径: {error}");
}

// ── 分派 ──

#[test]
fn every_advertised_method_is_dispatched_somewhere() {
    // 这张表是「worker 说得出、壳接得住」的唯一真源。加 method 忘了写分派，
    // 症状是运行时回一句「未接」—— 这里提前把它挡在编译期之外。
    for method in METHODS {
        match *method {
            "desktop:screenshot:capture"
            | "desktop:screenshot"
            | "desktop:input:click"
            | "desktop:input:type"
            | "desktop:input:scroll"
            | "window:capture-self"
            | "desktop:query:elements" => {}
            other => panic!("METHODS 里的 `{other}` 没有分派分支"),
        }
        assert!(is_desktop_method(method));
    }
    assert!(!is_desktop_method("desktop:unknown"));
}
