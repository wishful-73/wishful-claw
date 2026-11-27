//! T-037：桌面控制 —— 截图、鼠标键盘注入、自家窗口截图。
//!
//! ## 为什么这一类活在壳里
//!
//! Electron 侧这两条线分别靠 `desktopCapturer` + `@jitsi/robotjs`（见
//! `src/main/ipc/desktop-screenshot.ts` / `desktop-control.ts`）。Tauri 没有对等物，
//! 但 Windows 本身就有，而且更直接：
//!
//! | 能力 | 壳侧实现 |
//! | --- | --- |
//! | 截屏 | GDI `BitBlt` 虚拟屏幕 DC + `GetDIBits` |
//! | 窗口截图 | `PrintWindow(PW_RENDERFULLCONTENT)`，失败退回屏幕 DC 裁剪 |
//! | 鼠标 / 键盘 | `SendInput`（绝对坐标走 `MOUSEEVENTF_VIRTUALDESK`） |
//! | 屏幕枚举 | `EnumDisplayMonitors` + `GetDpiForMonitor` |
//!
//! ## 坐标系（与 Electron S-272 那一套逐条对齐）
//!
//! - 截图宽度 **= 物理像素**。`BitBlt` 出来本来就是物理像素，所以 `imageScale` 恒为 1 ——
//!   Electron 那边要用它兜 `desktopCapturer` 在 4K 上把缩略图压到上限的情况，这边不存在。
//! - 点击 / 滚动的 `x`/`y` 优先按**绝对物理像素**解释；两个值都落在 0~1 且至少一个是小数时，
//!   按「最近一次截图里的比例」解释（判定规则见 [`resolve_coordinate_pair`]，那是从
//!   `lib/desktop-coordinate.ts` 逐行搬过来的，别再改口径）。
//! - 屏幕边界一律用**物理像素**校验。`GetSystemMetrics` / `EnumDisplayMonitors` 在
//!   per-monitor-v2 aware 进程里返回的就是物理像素，与 Electron 主进程同档。
//!
//! ## 与 Electron 的一处**有意**放宽
//!
//! `desktop-screenshot.ts` 只截主屏，窗口在副屏上会直接报错。这里 `BitBlt` 直接打整个
//! 虚拟屏幕，`windowRect` 落在哪块屏都截得出来 —— 报错文字里那句「Window capture only
//! covers the primary display for now」在本壳上不再成立。少一个失败面，不是行为漂移。

pub mod capture;
pub mod grid;
pub mod input;

#[cfg(test)]
mod tests;

use std::sync::Mutex;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri::AppHandle;

/// 由本模块负责的 worker 反向 method。
///
/// 加新的一条时三处一起改：这里、[`handle_reverse`] 的分派、`docs/tauri-ipc-coverage.md`。
pub const METHODS: &[&str] = &[
    "desktop:screenshot:capture",
    "desktop:screenshot",
    "desktop:input:click",
    "desktop:input:type",
    "desktop:input:scroll",
    "window:capture-self",
    "desktop:query:elements",
];

pub fn is_desktop_method(method: &str) -> bool {
    METHODS.contains(&method)
}

/// 处理一条桌面反向请求。
///
/// **永远返回 `Ok`**：失败也包成 `{success:false, error}` 的**结果**回给 worker。
/// worker 侧（`AgentRuntimeDesktopExecutor`）读的是 `response.success`，包成错误通道
/// 会让它少一层可读的上下文；而 `Ok` 里带 `error` 才是这条链路原本的契约。
pub fn handle_reverse(app: &AppHandle, method: &str, params: &MpValue) -> JsonValue {
    handle_json(app, method, &crate::bridge::mp_to_json(params))
}

/// 同 [`handle_reverse`]，入参已经是 JSON。
///
/// 两个入口（worker 反向请求、渲染层正向 invoke）共用这一份分派 —— 否则
/// 「反向通、正向不通」这类半截实现，只有在渲染层真去调的时候才会暴露，
/// 而那时表现只是一句 `Unsupported method`（兜底猜名猜出来的），看着像 worker 缺方法。
pub fn handle_json(app: &AppHandle, method: &str, args: &JsonValue) -> JsonValue {
    match method {
        "desktop:screenshot:capture" | "desktop:screenshot" => capture::screen(app, args),
        "window:capture-self" => capture::window_self(app, args),
        "desktop:input:click" => input::click(args),
        "desktop:input:type" => input::type_text(args),
        "desktop:input:scroll" => input::scroll(args),
        "desktop:query:elements" => capture::query_elements(args),
        other => json!({
            "success": false,
            "error": format!("Tauri 壳未接这条桌面 method：{other}"),
        }),
    }
}

/// 矩形。用 `f64` 是因为两个来源都是小数：`windowRect`（worker 侧算出来的物理像素）
/// 和相对坐标换算结果。
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self { x, y, width, height }
    }

    pub fn right(&self) -> f64 {
        self.x + self.width
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.height
    }

    /// 从 JSON 读 `{x, y, width, height}`。任何一个字段缺失或不是数就当「没给」——
    /// 局部可用的矩形没法参与裁剪，猜一个默认值只会截出一张错位的图。
    pub fn from_json(value: &JsonValue) -> Option<Rect> {
        let get = |key: &str| value.get(key).and_then(|v| v.as_f64());
        Some(Rect::new(get("x")?, get("y")?, get("width")?, get("height")?))
    }

    /// 圆整成整数像素。`BitBlt` 只吃 `i32`，而裁剪算出来的边常常带小数。
    pub fn rounded(&self) -> (i32, i32, i32, i32) {
        let x = self.x.round() as i32;
        let y = self.y.round() as i32;
        let w = self.width.round() as i32;
        let h = self.height.round() as i32;
        (x, y, w, h)
    }
}

/// 两块矩形的交集，空集返回 `None`。
///
/// 与 `desktop-screen.ts:intersectRects` 同判据：`right <= x` 就是空集，
/// 别让它变成一张 0×0 的 PNG 再往上传。
pub fn intersect(a: Rect, b: Rect) -> Option<Rect> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = a.right().min(b.right());
    let bottom = a.bottom().min(b.bottom());
    if right <= x || bottom <= y {
        return None;
    }
    Some(Rect::new(x, y, right - x, bottom - y))
}

/// 若干矩形的最小并集包围盒。屏幕枚举用它算「整个桌面」。
pub fn union(rects: &[Rect]) -> Option<Rect> {
    let first = rects.first()?;
    let mut out = *first;
    for rect in &rects[1..] {
        let min_x = out.x.min(rect.x);
        let min_y = out.y.min(rect.y);
        let max_x = out.right().max(rect.right());
        let max_y = out.bottom().max(rect.bottom());
        out = Rect::new(min_x, min_y, max_x - min_x, max_y - min_y);
    }
    Some(out)
}

/// 点是否落在桌面范围内（半开区间，右下边界排除）。
pub fn is_point_inside(bounds: Rect, x: f64, y: f64) -> bool {
    x >= bounds.x && x < bounds.right() && y >= bounds.y && y < bounds.bottom()
}

/// 最近一次成功截图的参照系（物理像素）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub origin_x: f64,
    pub origin_y: f64,
    pub width: f64,
    pub height: f64,
}

impl Frame {
    /// worker 侧报的 `originX/originY/width/height`（图片自身的像素尺寸与位置）。
    pub fn from_capture(rect: Rect) -> Self {
        Self {
            origin_x: rect.x,
            origin_y: rect.y,
            width: rect.width,
            height: rect.height,
        }
    }
}

/// 纯内存、不落盘的参照系。进程重启就没了 —— 那时也不存在「上一张图」。
static LAST_FRAME: Mutex<Option<Frame>> = Mutex::new(None);

pub fn set_last_frame(frame: Frame) {
    if let Ok(mut slot) = LAST_FRAME.lock() {
        *slot = Some(frame);
    }
}

pub fn last_frame() -> Option<Frame> {
    LAST_FRAME.lock().ok().and_then(|slot| *slot)
}

/// 判定并换算一对坐标。**与 `lib/desktop-coordinate.ts:resolveCoordinatePair` 逐条一致。**
///
/// - 两个值都在 0~1 且至少一个不是整数 ⇒ 按相对比例解释，乘图片尺寸再加图片原点；
/// - 其余情况（含 `0,0` / `1,1` / 任何 > 1 的值）⇒ 绝对物理像素，原样返回；
/// - 相对坐标但还没有参照图 ⇒ 明确报错，把模型引回「先截一张」或「改用绝对像素」。
pub fn resolve_coordinate_pair(
    x: f64,
    y: f64,
    frame: Option<Frame>,
) -> Result<(f64, f64, bool), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("Invalid click coordinates.".to_string());
    }

    let in_unit_range = |v: f64| (0.0..=1.0).contains(&v);
    let is_integer = |v: f64| v.fract() == 0.0;
    let looks_relative = in_unit_range(x) && in_unit_range(y) && (!is_integer(x) || !is_integer(y));

    if !looks_relative {
        return Ok((x, y, false));
    }

    let Some(frame) = frame else {
        return Err(relative_without_reference());
    };
    if frame.width <= 0.0 || frame.height <= 0.0 {
        return Err(relative_without_reference());
    }

    Ok((
        frame.origin_x + x * frame.width,
        frame.origin_y + y * frame.height,
        true,
    ))
}

/// 相对坐标缺参照图时的报错文案。输入与滚动两条线共用，保证说的是同一句话。
pub fn relative_without_reference() -> String {
    "Relative coordinates (0~1) need a reference image, but no screenshot has been taken yet. \
     Call DesktopScreenshot first, or pass absolute screen pixels instead."
        .to_string()
}

/// 把桌面并集画成报错里的区间文字，对齐 `describeDesktopBounds()`。
pub fn describe_bounds(bounds: Rect) -> String {
    format!(
        "({},{})-({},{})",
        bounds.x.round() as i64,
        bounds.y.round() as i64,
        bounds.right().round() as i64,
        bounds.bottom().round() as i64
    )
}
