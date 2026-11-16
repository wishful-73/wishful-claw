// T-329 圆角实验装置
//
// 目的：**一次并排看完所有候选修法**，不再在剪贴板面板上反复改。
//
// 开四个窗口，窗口参数完全一致（transparent + decorations(false) + 关缩放），
// 唯一的差别是 WebView2 承载层怎么处理：
//
//   A  base    什么都不做                          —— 基线，问题应复现
//   B  clear   SetDefaultBackgroundColor(A:0)      —— 文档 11:2x 的说法
//   C  match   SetDefaultBackgroundColor(#FFFFFF)  —— 补丁里的说法
//   D  glass   DwmExtendFrameIntoClientArea(-1)    —— 文档 §8.5 的说法
//
// 四个窗口横排一行，同一张截图里直接比。

use std::io::Write;
use std::time::Instant;

use tauri::{WebviewUrl, WebviewWindowBuilder};

static mut START: Option<Instant> = None;

fn stamp() -> String {
    unsafe {
        let s = START.get_or_insert_with(Instant::now);
        format!("{:>6.1}s", s.elapsed().as_secs_f64())
    }
}

macro_rules! log {
    ($($arg:tt)*) => {{
        println!("[corner {}] {}", stamp(), format!($($arg)*));
        let _ = std::io::stdout().flush();
    }};
}

struct Probe {
    label: &'static str,
    tag: &'static str,
    note: &'static str,
}

const PANEL_W: f64 = 280.0;
const PANEL_H: f64 = 380.0;
const GAP: f64 = 24.0;

/// 与主程序 `overlay_window.rs::square_off` 逐行对齐的那两个 DWM 调用。
/// 用来验证：是不是这两条改了几何（造成矩形/客户区偏移）。
#[cfg(windows)]
#[allow(dead_code)]
fn square_off_like_main(window: &tauri::WebviewWindow, label: &str) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
    };

    let Ok(raw) = window.hwnd() else { return };
    let hwnd = windows::Win32::Foundation::HWND(raw.0);

    let corner = DWMWCP_DONOTROUND;
    let r1 = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner as *const _ as *const core::ffi::c_void,
            std::mem::size_of_val(&corner) as u32,
        )
    };

    const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;
    let r2 = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &DWMWA_COLOR_NONE as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        )
    };

    log!(
        "{label}: square_off 模拟 corner={:?} border={:?}",
        r1.is_ok(),
        r2.is_ok()
    );
}

/// 窗口建好后再施加原生处理 —— 需要 window 引用才拿得到 WebView2 控制器。
///
/// 当前轮次不调用（只验页面 CSS 的影响）。保留以备下一轮对照。
#[cfg(windows)]
#[allow(dead_code)]
fn apply_probe(window: &tauri::WebviewWindow, label: &str) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller2, COREWEBVIEW2_COLOR,
    };
    use windows::core::Interface;

    match label {
        "A_base" => {
            log!("{label}: 不做任何处理（基线）");
        }

        "B_clear" | "C_match" => {
            let color = if label == "B_clear" {
                COREWEBVIEW2_COLOR { A: 0, R: 0, G: 0, B: 0 }
            } else {
                COREWEBVIEW2_COLOR {
                    A: 255,
                    R: 255,
                    G: 255,
                    B: 255,
                }
            };

            // `with_webview` 的闭包返回值必须是 `()`，结果用 channel 带回来。
            let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
            let called = window.with_webview(move |platform| {
                let outcome = unsafe {
                    let controller = platform.controller();
                    match controller.cast::<ICoreWebView2Controller2>() {
                        Ok(c) => c.SetDefaultBackgroundColor(color).map_err(|e| format!("{e}")),
                        Err(e) => Err(format!("cast 失败: {e}")),
                    }
                };
                let _ = tx.send(outcome);
            });

            match called {
                Ok(()) => match rx.recv() {
                    Ok(Ok(())) => log!("{label}: SetDefaultBackgroundColor 成功"),
                    Ok(Err(e)) => log!("{label}: SetDefaultBackgroundColor 失败: {e}"),
                    Err(e) => log!("{label}: 回调丢失: {e}"),
                },
                Err(e) => log!("{label}: with_webview 失败: {e}"),
            }
        }

        "D_glass" => {
            use windows::Win32::Graphics::Dwm::DwmExtendFrameIntoClientArea;
            use windows::Win32::UI::Controls::MARGINS;

            let Ok(raw) = window.hwnd() else {
                log!("{label}: 取 hwnd 失败");
                return;
            };
            let hwnd = windows::Win32::Foundation::HWND(raw.0);
            let margins = MARGINS {
                cxLeftWidth: -1,
                cxRightWidth: -1,
                cyTopHeight: -1,
                cyBottomHeight: -1,
            };
            match unsafe { DwmExtendFrameIntoClientArea(hwnd, &margins) } {
                Ok(()) => log!("{label}: DwmExtendFrameIntoClientArea(-1) 成功"),
                Err(e) => log!("{label}: DwmExtendFrameIntoClientArea(-1) 失败: {e}"),
            }
        }

        // E：完全照抄剪贴板面板 —— 包括 square_off 与 center()。
        "E_like_clipboard" => {
            square_off_like_main(window, label);
        }

        _ => {}
    }
}

fn main() {
    unsafe {
        START = Some(Instant::now());
    }

    let probes = [
        Probe {
            label: "A_base",
            tag: "A 基准",
            note: "直接 build，可见",
        },
        Probe {
            label: "B_hidden",
            tag: "B visible(false) 后 show",
            note: "模仿剪贴板面板的建窗方式",
        },
        Probe {
            label: "C_center",
            tag: "C hidden + center",
            note: "再加 center()",
        },
        Probe {
            label: "D_datadir",
            tag: "D 共用 WebView2 目录",
            note: "data_directory 指向同一目录",
        },
    ];

    tauri::Builder::default()
        .setup(move |app| {
            for (i, p) in probes.iter().enumerate() {
                let url = format!(
                    "blurtest.html?tag={}&blur=1&solid=0",
                    urlencode(p.tag)
                );

                let x = 100.0 + (PANEL_W + GAP) * (i % 5) as f64;
                let y = if i < 5 { 100.0 } else { 100.0 + PANEL_H + GAP };

                let mut b = WebviewWindowBuilder::new(app, p.label, WebviewUrl::App(url.into()))
                    .title(p.label)
                    .inner_size(PANEL_W, PANEL_H)
                    .position(x, y)
                    .decorations(false)
                    .transparent(true)
                    .resizable(false)
                    .skip_taskbar(true)
                    .always_on_top(true)
                    .shadow(false);

                // 逐个复现剪贴板窗口多出来的那些调用，看哪个改了几何
                match p.label {
                    // B：先隐藏再 show（剪贴板就是这么干的）
                    "B_hidden" => b = b.visible(false),
                    // C：先隐藏 + center()
                    "C_center" => b = b.visible(false).center(),
                    // D：共用 WebView2 数据目录（剪贴板的 .data_directory）
                    "D_datadir" => {
                        b = b.data_directory(
                            std::env::temp_dir().join("probe-webview2-shared"),
                        )
                    }
                    _ => {}
                }

                let built = b.build();
                match built {
                    Ok(w) => {
                        log!("{} 窗口已建（x={x}）", p.label);
                        // B/C 是 visible(false) 建出来的，要手动 show
                        if p.label.starts_with('B') || p.label.starts_with('C') {
                            let _ = w.show();
                        }
                    }
                    Err(e) => log!("{} 窗口创建失败: {e}", p.label),
                }
            }

            log!("四个窗口建完，请截图对比");
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("实验程序启动失败");
}

/// 极简 URL 编码（只处理会破坏 query 的字符）。
fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
