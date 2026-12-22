//! 主窗口构建、托盘、窗口事件（T-054 / T-060 / T-067 / T-174 / T-177 / T-200）。
//!
//! 这一段是**顺序敏感**的：拖放处理器只能装一次（重复装会让每个事件触发 N 次），
//! 托盘必须在 close-guard 之前建（否则关不掉），close-guard 必须在最大化事件
//! 之后挂（保持「一个来源一条事件处理器」，排错时不用在两个闭包里找）。

use tauri::{Emitter, Manager};

use crate::brand;
use crate::bridge;
use crate::drag_drop;
use crate::login_item;
use crate::log;
use crate::minimize_freeze;
use crate::nav;
use crate::shim;
use crate::tray;
use crate::webview_env;

/// 建主窗口，并把这一轮窗口生命周期里的钩子全挂上。
///
/// 返回 `hidden_start`：`--hidden` 启动时调用方要据此决定是否弹「已在后台启动」。
pub fn create(
    app: &tauri::App,
    project_dir: &str,
    is_dev: bool,
    dev_url: Option<&str>,
    webview_data_dir: std::path::PathBuf,
) -> Result<(tauri::WebviewWindow, bool), Box<dyn std::error::Error>> {
// ── 2. 主窗口：无系统边框，标题栏由前端 TitleBar 自己画 ──
//
// T-067 / T-655：dev 地址解析成 `Url` 现在**只**给导航守卫的白名单用。
// 主窗口 URL 两模式统一是 `wishful://localhost/`（`app_protocol::page_url("")`，协议层把 `/`
// 归一化到 index.html）—— dev 也走壳自己的协议读 `dist-renderer`，不再直连 dev server。
// 解析失败仍直接报错，不要静默降级：白名单缺了会把 dev 外链误判。
//
// T-690：主页面必须落在根路径 `/`，不能是 `/index.html`。插件普遍把 `location.pathname`
// 当挂载前缀（上游 dsh web 宿主页面就是 `/`）；写成 `/index.html` 时 dsh-boot-suite 的
// `withBase` 会拼出 `/index.html/dsh-startup/...`、`/index.html/chat-wallpaper/...` → 404，
// 启动动画自举失败、聊天背景读配置报 `not found` 不是合法 JSON。
let dev_origin: Option<tauri::Url> = match dev_url.as_deref() {
    Some(u) => Some(
        u.parse::<tauri::Url>()
            .map_err(|e| format!("WISHFUL_CLAW_DEV_URL 非法: {e}"))?,
    ),
    None => None,
};

let url = crate::app_protocol::page_url("");

// 导航守卫是 `'static` 闭包，拿不到上面的借用，必须自己持有一份。
let dev_origin_for_nav = dev_origin.clone();

// ── T-177：静默启动 ──
//
// 判据只有 argv 里有没有**整参数** `--hidden`（`login_item::should_show_on_startup`）。
// 这是登录项写进注册表的那条命令行的另一半：`apply_login_item(open, hide)`
// 决定写不写这个参数，这里决定读到之后藏不藏窗口 —— 写与读共用一个字面量。
//
// **不从 `main-window-config.json` 读 `hideWindowOnLaunch` 来决定**：
// 那个开关的含义是「由登录项启动时藏起来」，手动双击图标不该悄悄什么都不显示。
// 只有 OS 真的把 `--hidden` 递进来才算数。
let hidden_start = !login_item::should_show_on_startup(std::env::args());
if hidden_start {
    log::log_line("检测到 --hidden：本次启动主窗口保持隐藏");
}

let shim = shim::script(project_dir, is_dev);

let mut window_builder = tauri::WebviewWindowBuilder::new(app, "main", url)
    .title(brand::display_name(is_dev))
    .inner_size(1440.0, 940.0)
    .min_inner_size(960.0, 640.0)
    // T-177 / T-640：**一律**建出来是藏着的，显示交给 `first_paint` 门。
    //
    // 用 `visible(false)` 而不是「建完再 hide()」：后者会让窗口先闪一下
    // 再消失，用户看到的是「打开了又关了」，比不显示更让人困惑。
    //
    // T-640 刀 3 之前这里写的是 `!hidden_start`（正常启动直接可见），
    // 代价是 WebView2 冷启动那几秒用户对着一块白板。现在是两条路都藏：
    // `--hidden` 由 `first_paint::Gate` 保持隐藏，正常启动等渲染层首帧就绪再 `show()`。
    .visible(false)
    // WebView2 的用户数据目录（Cache / Local Storage / IndexedDB / Cookies）。
    //
    // 不显式给的话，Tauri 会回落到 `app_local_data_dir()`，也就是
    // `%LOCALAPPDATA%\com.wishfulclaw.desktop`——**与 WISHFULCLAW_DATA_DIR
    // 完全脱钩**（见 tauri 2.12.5 src/manager/webview.rs 的 "in `windows`,
    // we need to force a data_directory"）。后果是：拿隔离数据目录做测试时，
    // 浏览器侧的 IndexedDB / localStorage 仍然读写同一个真实目录，测试互相污染。
    //
    // 放到 `<data_dir>/webview` 后，隔离目录才真的是「整套隔离」。
    .data_directory(webview_data_dir)
    // 调试端口：只在**显式**给了 `WISHFUL_CLAW_CDP_PORT` 时开，
    // 不按 dev/prod 自动开 —— 默认暴露 CDP 等于把渲染层完全交给本机
    // 任何进程，生产构建更不能有这个口子。
    //
    // 用来验「RSS 高是真泄漏还是惰性 GC」：CDP 能直接
    // `HeapProfiler.collectGarbage` 拿活对象大小（`--js-flags=--expose-gc`
    // 是 Wry 默认带的，不用额外配）。
    // 居中放置：不指定位置时 Windows 会把窗口丢在左上角
    .center()
    // 前端自带 TitleBar + WindowControls（Electron 侧是 frame: false），
    // 留着系统边框就是多一层窗体头。
    .decorations(false)
    .initialization_script(&shim)
    // ── T-067：顶层导航守卫（旧实现 `index.ts:189` 的 will-navigate 对应物）──
    //
    // ⚠️ 这个回调**初始加载也会触发**。`decide()` 里必须放行 wishful.localhost
    // （T-655）、dev origin 与 `tauri.localhost`，否则壳直接白屏 —— 这是最容易写错的一处。
    //
    // 为什么返回 false 而不是「先放行再跳转」：`on_navigation` 的语义是
    // 「允许/取消」，取消之后页面停在原处，正好是要的效果。
    .on_navigation(move |nav_url| {
        let decision = nav::decide(nav_url, dev_origin_for_nav.as_ref());
        match decision {
            nav::Decision::Allow => true,
            nav::Decision::External => {
                // 与 `shell:openExternal` 走同一份协议白名单
                // （`bridge::ALLOWED_EXTERNAL_PROTOCOLS`），不另起一套。
                match bridge::open_external_str(nav_url.as_str()) {
                    Ok(()) => log::log_line(&format!(
                        "导航守卫：外链交系统浏览器 {nav_url}"
                    )),
                    Err(e) => log::log_line(&format!(
                        "导航守卫：外链拦截失败 {nav_url} — {e}"
                    )),
                }
                false
            }
            nav::Decision::Drop => {
                log::log_line(&format!("导航守卫：丢弃顶层导航 {nav_url}"));
                false
            }
        }
    })
    // ── T-067 第二层：`window.open` / target=_blank ──
    //
    // 旧实现 `index.ts:176` 的 `setWindowOpenHandler` 对应物。wry 在**没有**
    // 这个 handler 时会走 WebView2 默认逻辑，也就是真弹一个新窗口 ——
    // 那个窗口没有 shim 也没有能力面，纯粹是泄漏。
    //
    // 一律 `Deny` 后交系统浏览器，与旧实现 `return { action: 'deny' }` 同语义。
    .on_new_window(|new_url, _features| {
        match bridge::open_external_str(new_url.as_str()) {
            Ok(()) => log::log_line(&format!(
                "导航守卫：window.open 交系统浏览器 {new_url}"
            )),
            Err(e) => log::log_line(&format!(
                "导航守卫：window.open 丢弃 {new_url} — {e}"
            )),
        }
        tauri::webview::NewWindowResponse::Deny
    });

// 只有显式要了调试端口才碰 `additional_browser_args` ——
// 传空串同样会覆盖 Wry 默认值（`Some("")` 不走 `unwrap_or_else`）。
//
// T-174：参数来源收进 `webview_env`，**其它窗口必须调同一个函数**。
// 同一个 `data_directory` 上两份环境如果参数不一致，WebView2 直接
// 报 `0x8007139F`（剪贴板面板踩过，见 `webview_env.rs` 顶部）。
if let Some(args) = webview_env::additional_browser_args() {
    log::log_line(&format!("WebView2 额外参数: {args}"));
    window_builder = window_builder.additional_browser_args(&args);
}

let window = window_builder.build()?;

// ── T-200：外部文件拖入 ──
//
// wry 注册拖放处理器时会 `SetAllowExternalDrop(false)`，页面层
// 收不到任何 DOM 拖放事件，外壳必须自己把路径递过去。
// 只装一次，重复装会让每个拖放事件触发 N 次。
drag_drop::install(&window);

// ── T-060：窗口行为对齐正式版 ──
// 最小化走系统默认（任务栏图标保留）；点 X 由 install_close_guard 隐藏到
// 托盘。T-060 初版「SC_MINIMIZE → 隐藏」已回滚：隐藏会让任务栏图标消失，
// 与预期相反。剩余问题是最小化时 WebView2 占位视口导致的消息重载
// （T-056 / T-060v2，见 docs/PROGRESS.md），在渲染层修。

// ── 2.5 托盘（T-054）：点 X 隐藏到托盘，退出走托盘菜单 ──
match tray::create(app, is_dev) {
    Ok(_) => log::log_line("托盘已创建"),
    Err(e) => {
        // 托盘失败不致命，但 close-guard 会让应用「关不掉」，必须报错让人看见
        log::log_line(&format!("托盘创建失败: {e}"));
        return Err(e.to_string().into());
    }
}

// ── T-061 / T-062：最小化期间冻结 WebView2 视口 ──
// 「最小化→恢复后滚动丢失 / 高度重算 / hover 卡死」的根因与修法都在
// `minimize_freeze.rs` 的模块头，这里只装一次。
minimize_freeze::install(&window)?;

// ── 3. 最大化状态变化推给前端，驱动 WindowControls 的图标切换 ──
let emitter = window.clone();
window.on_window_event(move |event| {
    if matches!(event, tauri::WindowEvent::Resized(_)) {
        if let Ok(maximized) = emitter.is_maximized() {
            let _ = emitter.emit("window:maximized", maximized);
        }
    }
});

// T-054：关闭拦截要在「最大化事件」注册**之后**再挂 —— 不冲突，但保持
// 事件处理器一个来源一条，排错时不用在两个闭包里找。
tray::install_close_guard(&window);
    Ok((window, hidden_start))
}

// ───────────────────────── 反向请求 ─────────────────────────
//
// worker → 壳的反向请求分三路（渲染端 / 主进程 method / 桌面控制），全部落在
// `reverse.rs`；本文件只负责把事件转过去。为什么必须保证回执，见那个文件的模块注释。

/// 把主窗口亮出来并抢到前台（T-086）。
///
/// 语义对齐旧实现 `src/main/main-window-visibility.ts` 的 `revealMainWindow`：
/// `show → unminimize → focus`，三步缺一不可。
///
/// - 只 `show()` 不 `set_focus()`：窗口会出现在任务栏但**不在最前**，用户以为
///   双击没反应（老程序最常见的那种"要再点一下"）。
/// - 只 `unminimize()` 不 `show()`：窗口确实从最小化恢复，但如果它是被
///   `hide()` 藏起来的（点 X 走的就是这条），仍然是全屏空白 —— 那是两条独立的状态。
///
/// 失败只记日志：这几个操作在窗口已销毁时会返回 Err，而窗口销毁本就意味着
/// 不该再有人来叫它。
///
/// ## 为什么是 `get_window` 不是 `get_webview_window`（T-274-A）
///
/// 开过内置浏览器之后，`get_webview_window("main")` 恒返回 `None` ——
/// `pane/create.rs` 往主窗口塞了 label 不同的子 webview，触发了 Tauri
/// `is_webview_window()` 的 `all()` 判断（详见 `tray::toggle_main_window` 的注释）。
///
/// 表现：**唤醒请求（`app:reveal-main-window`）静默失败**，只在这行日志里留一句
/// 「主窗口不存在」，用户看到的是窗口不出来。这里只需要 `Window` 的方法，用 `get_window` 即可。
pub fn reveal_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(window) = app.get_window("main") else {
        log::log_line("唤醒请求到达，但主窗口不存在");
        return;
    };
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    log::log_line("主窗口已恢复到前台");
}

