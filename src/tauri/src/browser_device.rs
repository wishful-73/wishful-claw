//! 内置浏览器的设备预设表（T-207）。
//!
//! ## 为什么 Rust 侧也要有一份
//!
//! 渲染层 `src/shared/browser-device-presets.ts` 已经有一份，纯数据 + 纯函数。
//! 但 `browser:set-device` 在 Electron 里是主进程算视口再调
//! `enableDeviceEmulation`；到 Tauri 壳里主进程没了，改由壳调 CDP
//! `Emulation.setDeviceMetricsOverride` —— **CDP 的 JSON 必须由壳自己拼**，
//! 所以宽度/高度/DPR/是否 mobile 这几项壳得自己知道。
//!
//! 另一条路是让渲染层把算好的视口塞进 `browser:set-device` 的载荷，
//! 但那要动旧实现同源的 `apply-browser-device.ts`，多一处偏离。预设表是本仓
//! 可以独立持有的稳定常量，复制一份更省事。
//!
//! ## 两边怎么保证不漂
//!
//! `tests` 里钉住 TS 那份的字面量（390×844@3、412×915@2.625、820×1180@2、
//! custom 夹取到 [320, 2560]）。谁改了 TS 没改这里，两边的数值就会对不上，
//! 而这类不一致在 UI 上只表现为「模拟的手机差几个像素」，很难被发现 ——
//! 所以只能靠测试盯。
//!
//! 对应关系：
//!
//! | `src/shared/browser-device-presets.ts` | 这里 |
//! |---|---|
//! | `resolveBrowserDeviceViewport` | [`resolve`] |
//! | `normalizeViewportSide` | [`normalize_side`] |
//! | `CUSTOM_VIEWPORT_MIN/MAX` | [`CUSTOM_VIEWPORT_MIN`] / [`CUSTOM_VIEWPORT_MAX`] |
//! | `CUSTOM_DEVICE_SCALE_FACTOR` | [`CUSTOM_DEVICE_SCALE_FACTOR`] |

use serde_json::{json, Value as JsonValue};

/// `custom` 模式的宽高夹取范围，与 TS 一致。
pub const CUSTOM_VIEWPORT_MIN: f64 = 320.0;
pub const CUSTOM_VIEWPORT_MAX: f64 = 2560.0;
/// `custom` 模式的 DPR 固定值，与 TS 一致。
pub const CUSTOM_DEVICE_SCALE_FACTOR: f64 = 3.0;
/// `custom` 模式缺省视口，与 TS 一致。
pub const DEFAULT_CUSTOM_WIDTH: f64 = 390.0;
pub const DEFAULT_CUSTOM_HEIGHT: f64 = 844.0;

/// 一个仿真视口。`mobile` 由预设决定，不走用户输入。
#[derive(Debug, Clone, PartialEq)]
pub struct Viewport {
    pub width: f64,
    pub height: f64,
    pub device_scale_factor: f64,
    pub mobile: bool,
}

impl Viewport {
    /// CDP `Emulation.setDeviceMetricsOverride` 的参数字符串。
    ///
    /// `screenWidth/Height` 与视口取同值：不给的话 Chrome 会拿屏幕尺寸当
    /// `screen.*`，`window.screen.width` 在仿真下报桌面分辨率 —— 站点用它做
    /// 「是不是手机」判断时会判错，然后就走了桌面布局。
    ///
    /// `scale: 1` 显式声明「内容不缩放」，与旧实现 Electron 的
    /// `enableDeviceEmulation` 对齐（`misc-handlers.ts:249` 传的就是 `scale: 1`）。
    /// CDP 不给 `scale` 时缺省也是 1，这里写出来是为了让两边参数逐项对得上，
    /// 排查时不用猜壳和主进程差在哪。
    ///
    /// ## 曾经的误判（留档，别再踩）
    ///
    /// 早先测 `about:blank` 上的仿真，`window.innerWidth` 在 iphone 模式下报
    /// **980**、在 `320×2560` 下报 **980×7840**，当时判成「WebView2 按 DPI 二次
    /// 放大」。**错**。980 是**页面没有 `<meta name="viewport">` 时移动端模拟的
    /// 默认 layout viewport 宽**（Chrome/WebView2 一致），高度按 `980/width`
    /// 等比放大 —— `320×3000 → 980×1838`、`600×600 → 980×980` 全都符合这个
    /// 比例，与 DPI 无关。真实站点都有 viewport meta，注进去之后实测：
    ///
    /// ```text
    /// iphone          -> 390×844  @3
    /// pixel           -> 412×915  @2.625
    /// ipad            -> 820×1180 @2
    /// custom 320×3000 -> 320×2560   （高度被 CUSTOM_VIEWPORT_MAX 夹取）
    /// custom 390×844  -> 390×844  @3
    /// ```
    ///
    /// 所以**验证设备仿真必须用带 viewport meta 的页面**，拿 `about:blank`
    /// 量视口只会量到 980。
    pub fn device_metrics_json(&self) -> String {
        json!({
            "width": round_px(self.width),
            "height": round_px(self.height),
            "deviceScaleFactor": self.device_scale_factor,
            "mobile": self.mobile,
            "scale": 1,
            "screenWidth": round_px(self.width),
            "screenHeight": round_px(self.height),
            "screenOrientation": {
                "type": if self.height >= self.width { "portraitPrimary" } else { "landscapePrimary" },
                "angle": 0
            },
        })
        .to_string()
    }
}

/// CDP 要整数像素；`2.625` 这种 DPR 保留小数，宽高取整。
fn round_px(value: f64) -> i64 {
    value.round() as i64
}

/// 把宽/高规整到 [`CUSTOM_VIEWPORT_MIN`, `CUSTOM_VIEWPORT_MAX`] 的整数。
///
/// 非法值（0、负数、NaN、非数字）回落 `fallback` —— 与 TS
/// `normalizeViewportSide` 同语义。
pub fn normalize_side(value: Option<f64>, fallback: f64) -> f64 {
    let parsed = match value {
        Some(v) if v.is_finite() && v > 0.0 => v,
        _ => return fallback,
    };
    parsed.round().clamp(CUSTOM_VIEWPORT_MIN, CUSTOM_VIEWPORT_MAX)
}

/// 解析某个设备模式对应的仿真视口。
///
/// `pc` 返回 `None` —— 表示「取消仿真、回到桌面形态」，不是缺省值。
pub fn resolve(mode: &str, custom_width: Option<f64>, custom_height: Option<f64>) -> Option<Viewport> {
    match mode {
        "iphone" => Some(Viewport {
            width: 390.0,
            height: 844.0,
            device_scale_factor: 3.0,
            mobile: true,
        }),
        "pixel" => Some(Viewport {
            width: 412.0,
            height: 915.0,
            device_scale_factor: 2.625,
            mobile: true,
        }),
        "ipad" => Some(Viewport {
            width: 820.0,
            height: 1180.0,
            device_scale_factor: 2.0,
            mobile: true,
        }),
        "custom" => Some(Viewport {
            width: normalize_side(custom_width, DEFAULT_CUSTOM_WIDTH),
            height: normalize_side(custom_height, DEFAULT_CUSTOM_HEIGHT),
            device_scale_factor: CUSTOM_DEVICE_SCALE_FACTOR,
            mobile: true,
        }),
        // `pc` 与任何未知值都按「不仿真」处理。旧实现 TS 的 `default: null`
        // 也是这个行为：宁可回到桌面形态，也不要留一个半死的仿真状态。
        _ => None,
    }
}

/// `browser:set-device` 的返回值。
///
/// 形如 `{ success: true, mode, viewport }`，其中 `viewport: null` 表示已取消仿真。
/// `mode` 原样回传，渲染层 `apply-browser-device.ts` 只用它记状态。
pub fn success_payload(mode: &str, viewport: Option<&Viewport>) -> JsonValue {
    let viewport_json = match viewport {
        Some(v) => json!({
            "width": v.width,
            "height": v.height,
            "deviceScaleFactor": v.device_scale_factor,
        }),
        None => JsonValue::Null,
    };
    json!({ "success": true, "mode": mode, "viewport": viewport_json })
}

/// 失败返回值。形状与旧实现 `misc-handlers.ts` 的 catch 分支一致。
pub fn failure_payload(error: &str) -> JsonValue {
    json!({ "success": false, "error": error })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 三个手机预设的数值必须与 `src/shared/browser-device-presets.ts` 逐字对齐。
    #[test]
    fn presets_match_the_renderer_table() {
        let iphone = resolve("iphone", None, None).expect("iphone 有视口");
        assert_eq!(
            (iphone.width, iphone.height, iphone.device_scale_factor),
            (390.0, 844.0, 3.0)
        );

        let pixel = resolve("pixel", None, None).expect("pixel 有视口");
        assert_eq!(
            (pixel.width, pixel.height, pixel.device_scale_factor),
            (412.0, 915.0, 2.625)
        );

        let ipad = resolve("ipad", None, None).expect("ipad 有视口");
        assert_eq!(
            (ipad.width, ipad.height, ipad.device_scale_factor),
            (820.0, 1180.0, 2.0)
        );

        assert!(iphone.mobile && pixel.mobile && ipad.mobile);
    }

    /// `pc` 是「取消仿真」，不是缺省视口 —— 返回 None 才能让壳发
    /// `Emulation.clearDeviceMetricsOverride`。
    #[test]
    fn pc_means_cancel_not_default() {
        assert_eq!(resolve("pc", None, None), None);
        assert_eq!(resolve("", None, None), None);
        assert_eq!(resolve("nonsense", Some(500.0), Some(900.0)), None);
    }

    #[test]
    fn custom_falls_back_and_clamps() {
        // 缺省
        let d = resolve("custom", None, None).expect("custom 有视口");
        assert_eq!((d.width, d.height), (390.0, 844.0));
        assert_eq!(d.device_scale_factor, CUSTOM_DEVICE_SCALE_FACTOR);

        // 夹取：99999 → 2560，10 → 320
        let clamped = resolve("custom", Some(99999.0), Some(10.0)).expect("custom 有视口");
        assert_eq!((clamped.width, clamped.height), (2560.0, 320.0));

        // 非法值回落缺省（0 / 负数 / NaN）
        let bad = resolve("custom", Some(0.0), Some(f64::NAN)).expect("custom 有视口");
        assert_eq!((bad.width, bad.height), (DEFAULT_CUSTOM_WIDTH, DEFAULT_CUSTOM_HEIGHT));

        let negative = resolve("custom", Some(-100.0), None).expect("custom 有视口");
        assert_eq!(negative.width, DEFAULT_CUSTOM_WIDTH);
    }

    #[test]
    fn custom_rounds_to_integers() {
        let v = resolve("custom", Some(400.4), Some(900.6)).expect("custom 有视口");
        assert_eq!((v.width, v.height), (400.0, 901.0));
    }

    #[test]
    fn device_metrics_json_has_cdp_shape() {
        let v = resolve("pixel", None, None).expect("pixel 有视口");
        let parsed: JsonValue = serde_json::from_str(&v.device_metrics_json()).expect("合法 JSON");

        assert_eq!(parsed["width"], json!(412));
        assert_eq!(parsed["height"], json!(915));
        assert_eq!(parsed["deviceScaleFactor"], json!(2.625));
        assert_eq!(parsed["mobile"], json!(true));
        // `scale: 1` 与旧实现 `enableDeviceEmulation` 对齐，字段缺了就是两边参数漂了
        assert_eq!(parsed["scale"], json!(1));
        // 屏幕尺寸跟视口同值，否则 `window.screen.width` 露桌面分辨率
        assert_eq!(parsed["screenWidth"], json!(412));
        assert_eq!(parsed["screenHeight"], json!(915));
        assert_eq!(parsed["screenOrientation"]["type"], json!("portraitPrimary"));
    }

    /// 横屏的 custom 要报 landscape，否则站点会把方向锁死。
    #[test]
    fn landscape_orientation_when_wider_than_tall() {
        let v = resolve("custom", Some(1200.0), Some(800.0)).expect("custom 有视口");
        let parsed: JsonValue = serde_json::from_str(&v.device_metrics_json()).expect("合法 JSON");
        assert_eq!(parsed["screenOrientation"]["type"], json!("landscapePrimary"));
    }

    #[test]
    fn success_payload_keeps_mode_and_viewport() {
        let v = resolve("iphone", None, None);
        let payload = success_payload("iphone", v.as_ref());
        assert_eq!(payload["success"], json!(true));
        assert_eq!(payload["mode"], json!("iphone"));
        assert_eq!(payload["viewport"]["width"], json!(390.0));

        // 取消仿真时 viewport 必须是 null，渲染层靠它判断「已回到桌面」
        let cancel = success_payload("pc", None);
        assert_eq!(cancel["viewport"], JsonValue::Null);
    }
}
