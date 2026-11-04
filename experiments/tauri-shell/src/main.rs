// WishfulClaw Tauri 2 外壳可行性样张
// 目标：只用上游 tauri = "2" + features = ["unstable"]，验证同窗口多 webview + 浮层。
//
// 用法：
//   tauri-shell-probe            载入 React 页面 + 2~3 个子 webview + 透明浮层
//   tauri-shell-probe --solo     只开 React 主窗口，零子 webview（真实日常基线）
//   tauri-shell-probe --empty    只开一个 about:blank 窗口（空窗 RSS 基线）

#![allow(unused_imports)]

mod overlay;

use std::io::Write;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::{LogicalPosition, LogicalSize, Manager, PhysicalPosition, WebviewBuilder, WebviewUrl};

static START: OnceLock<Instant> = OnceLock::new();

fn stamp() -> String {
    let start = START.get().copied().unwrap_or_else(Instant::now);
    format!("{:>6.1}s", start.elapsed().as_secs_f64())
}

macro_rules! log {
    ($($arg:tt)*) => {{
        println!("[probe {}] {}", stamp(), format!($($arg)*));
        let _ = std::io::stdout().flush();
    }};
}

#[tauri::command]
fn ping(tag: String) -> String {
    log!("IPC ping 收到，来自 {tag}");
    format!("pong:{tag}")
}

fn main() {
    let _ = START.set(Instant::now());
    let empty = std::env::args().any(|a| a == "--empty");
    // --solo：只开 React 主窗口，不加子 webview、不起浮层。
    // 这是最贴近真实日常的基线 —— 写代码时根本不开内置浏览器。
    let solo = std::env::args().any(|a| a == "--solo");

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![ping])
        .setup(move |app| {
            // 主窗口在 Rust 里建，方便 --empty 时直接挂 about:blank
            let main = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                if empty {
                    WebviewUrl::External("about:blank".parse()?)
                } else {
                    WebviewUrl::App("index.html".into())
                },
            )
            .title("WishfulClaw Tauri Probe")
            .inner_size(1280.0, 800.0)
            .build()?;
            let window = app.get_window("main").expect("主窗口存在");
            log!(
                "主窗口 OK（{}）",
                if empty { "about:blank 空窗" } else { "React devUrl" }
            );

            if empty {
                return Ok(());
            }
            if solo {
                log!("--solo：跳过子 webview 与浮层，只留 React 主窗口");
                return Ok(());
            }

            // ── 1. 同窗口再加 2 个 webview（第 3 个用来试重叠与 Z 序）──
            let left = window.add_child(
                WebviewBuilder::new(
                    "left",
                    WebviewUrl::External("http://127.0.0.1:5211/browser.html?side=left".parse()?),
                ),
                LogicalPosition::new(24.0, 140.0),
                LogicalSize::new(600.0, 600.0),
            )?;
            log!("add_child(left) 成功");

            let right = window.add_child(
                WebviewBuilder::new(
                    "right",
                    WebviewUrl::External("http://127.0.0.1:5211/browser.html?side=right".parse()?),
                ),
                LogicalPosition::new(648.0, 140.0),
                LogicalSize::new(600.0, 600.0),
            )?;
            log!("add_child(right) 成功");

            let third = window.add_child(
                WebviewBuilder::new(
                    "third",
                    WebviewUrl::External("http://127.0.0.1:5211/browser.html?side=third".parse()?),
                ),
                LogicalPosition::new(320.0, 300.0),
                LogicalSize::new(320.0, 220.0),
            )?;
            log!("add_child(third) 成功 —— 同窗口子 webview 总数 = 3（+ 父 webview）");

            // ── 2. 浮层：独立透明置顶小窗（HTML），浮在子 webview 之上 ──
            let overlay = tauri::WebviewWindowBuilder::new(
                app,
                "overlay",
                WebviewUrl::App("overlay.html".into()),
            )
            .title("probe-overlay")
            .inner_size(430.0, 120.0)
            .decorations(false)
            .transparent(true)
            .resizable(false)
            .focused(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .shadow(false)
            .build();

            match overlay {
                Ok(w) => {
                    log!("浮层窗口（透明 HTML）创建成功");
                    if let (Ok(o), Ok(m)) = (w.hwnd(), main.hwnd()) {
                        overlay::set_owner(o.0 as isize, m.0 as isize);
                    }
                    let ov = w.clone();
                    let mw = main.clone();
                    // 跟随主窗口位置（50ms 轮询；生产应改监听 WM_MOVE/WM_SIZE）
                    std::thread::spawn(move || {
                        let mut last = (i32::MIN, i32::MIN);
                        for _ in 0..7200 {
                            let pos = mw.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
                            if (pos.x, pos.y) != last {
                                last = (pos.x, pos.y);
                                let _ = ov.set_position(PhysicalPosition::new(
                                    pos.x + 60,
                                    pos.y + 300,
                                ));
                            }
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    });
                }
                Err(e) => log!("浮层窗口创建失败: {e}"),
            }

            // ── 3. 各自独立导航 / eval / 动态销毁 / 覆盖层遮挡取证 ──
            let left2 = left.clone();
            let right2 = right.clone();
            let third2 = third.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(6));
                match right2
                    .navigate("http://127.0.0.1:5211/browser.html?side=right&nav=2".parse().unwrap())
                {
                    Ok(_) => log!("right 被独立导航到 ?side=right&nav=2"),
                    Err(e) => log!("right 导航失败: {e}"),
                }
                let _ = left2.eval(
                    "document.getElementById('nav-flag').textContent='left: Rust eval 写入 ✓'",
                );
                let _ = right2.eval(
                    "document.getElementById('nav-flag').textContent='right: 已独立导航 ✓'",
                );
                let _ = third2.eval(
                    "document.getElementById('nav-flag').textContent='third: 重叠层 ✓'",
                );
                log!("对 3 个子 webview 分别 eval，互不影响");

                std::thread::sleep(Duration::from_secs(8));
                match third2.close() {
                    Ok(_) => log!("third 子 webview 已关闭（动态增删可用）"),
                    Err(e) => log!("关闭 third 失败: {e}"),
                }

                // 把 left 子 webview 移出可视区，父 webview 里那个红色 HTML 浮层
                // 就会露出来 —— 这是「HTML 覆盖层被原生 webview 遮住」的直接证据。
                // 每 30s 一轮，方便截图取证。
                for _ in 0..20 {
                    std::thread::sleep(Duration::from_secs(22));
                    let _ = left2.set_position(LogicalPosition::new(4000.0, 3000.0));
                    log!("left 已移出可视区 → 父 webview 的红色 HTML 浮层此刻应可见（遮挡取证）");
                    std::thread::sleep(Duration::from_secs(8));
                    let _ = left2.set_position(LogicalPosition::new(24.0, 140.0));
                    log!("left 已移回原位");
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Tauri 应用启动失败");
}
