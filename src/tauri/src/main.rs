// WishfulClaw Tauri 2 壳 —— 真实应用入口。
//
// 与 experiments/tauri-shell 的区别：那个是验证样张，只放测试页；
// 这个加载旧实现真实的 React 前端，并把 window.api 桥到同一个 C# worker。
//
// 启动顺序：`startup::prepare`（身份与环境）→ `boot_worker`（单实例锁 + worker）
// → `boot_window`（主窗口 + 托盘）→ `boot_services`（后台服务）。
// 本文件只做**顺序编排**，每一段的「为什么必须这个顺序」写在各模块头。
//
// dev/生产的分界线与 Electron 侧一致（`app.isPackaged` 的等价物）：
//   debug 构建，或显式 `WISHFUL_CLAW_SHELL_DEV=1`  ⇒ dev
//   release 构建                                  ⇒ 生产

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_changes;
mod app_protocol;
mod boot_services;
mod boot_window;
mod boot_worker;
mod bridge;
mod brand;
mod browser_device;
mod channel;
mod clipboard;
mod clipboard_history;
mod clipboard_image;
mod clipboard_window;
mod crash_guard;
mod cron;
mod data_dir;
mod cron_scheduler;
mod desktop;
mod dialog;
mod draft;
mod drag_drop;
mod events;
mod extension;
// T-640 刀 3：主窗口等渲染层首帧就绪再显示。
mod first_paint;
mod follow_up;
mod free_chat_window;
mod fs;
mod git;
mod http;
mod image;
mod image_fetch;
mod image_generate;
mod launcher;
mod legacy_webview_profile;
mod log;
mod login_item;
mod main_window_config;
mod mcp;
mod media;
mod media_retention;
mod minimize_freeze;
mod memory;
mod memory_organization;
mod migrate_1x;
mod nav;
mod notify;
mod overlay_window;
mod pane;
mod plugin_view;
mod proc;
mod reverse;
// T-526：Node 运行时按需下载（下载 / 校验 / 解压）。必须在 `mod sidecar` 之前被
// 声明？不 —— Rust 的模块声明顺序不影响解析，这里按字母序放。
// 运行时（T-526 / T-527）：下载 / 校验 / 解压的共用层 + 两路编排。
// `dist_fetch` 只管「跟官方源打交道」，`runtime_job` 管任务槽，
// `node_fetch` / `pwsh_fetch` 各自认自家的版本表与包名。
mod dist_fetch;
mod node_fetch;
mod pwsh_fetch;
mod pwsh_shell;
mod runtime_job;
mod runtime_node;
mod runtime_pwsh;
mod shim;
mod shortcut_hook;
mod shortcut_keys;
mod shortcuts;
mod single_instance;
mod sidecar;
mod skills;
mod ssh;
mod startup;
mod startup_trace;
mod sysinfo_channel;
mod terminal;
mod updater;
mod tray;
mod webview_env;
mod webview_watch;
mod worker;

use std::sync::Arc;

use bridge::AppState;
use tauri::Manager;

fn main() {
    // 编译期闸门：release 构建必须带 `custom-protocol`。
    //
    // 2026-11-04 实测踩过的坑：`Cargo.toml` 漏声明该 feature 时，`cargo build --release`
    // 照样成功、日志照样打印「模式: 生产」，但 Tauri 内部 `cfg(dev)` 为真 ——
    // 窗口去连 `tauri.conf.json` 的 `devUrl`（127.0.0.1:5173），前端资产根本不编进 exe。
    // 症状是「不开 dev server 就白屏」「测出来的内存是 dev server 的」，而且没有任何报错。
    // 这种沉默的错必须变成编译失败，不能靠人记得。
    #[cfg(all(not(debug_assertions), not(feature = "custom-protocol")))]
    compile_error!(
        "release 构建缺 custom-protocol feature：请用 `cargo build --release --features custom-protocol`，\
         否则壳会连 devUrl 而不是加载 dist-renderer"
    );

    let env = startup::prepare();
    let startup::Env {
        is_dev,
        project_dir,
        data_dir,
        dev_url,
    } = env;

    tauri::Builder::default()
        // 目录 / 文件选择对话框（`fs:select-*`）。插件必须在 builder 阶段注册，
        // 漏了它 `app.dialog()` 会 panic —— 不是编译错误，是运行时才炸。
        .plugin(tauri_plugin_dialog::init())
        // 桌面通知（`notify:desktop` / `notification:show`，T-069）。
        // 之前这两个 channel 在 `bridge.rs` 里固定返回 `{success:true}` —— 界面以为
        // 弹出去了，实际什么都没发生。插件同样必须在 builder 阶段注册，漏了它
        // `app.notification()` 会 panic。
        .plugin(tauri_plugin_notification::init())
        // 开机自启（`app:get/set-login-item-settings`，T-070）。
        //
        // T-177：**不再注册 `tauri-plugin-autostart`**。那个插件的命令行参数在
        // `init()` 时定死，而 `--hidden` 必须能随配置开、随配置关；它的底层
        // `auto-launch 0.6.0` 还有个把路径不加引号拼进注册表的 bug（装到
        // `C:\Program Files\...` 下开机什么都不启动）。现在由 `login_item.rs`
        // 直接读写 `HKCU\...\Run`，见那里的模块头。
        // 剪贴板面板与主窗口的全局快捷键（T-174 / T-177）。必须 builder 阶段注册，
        // 漏了 `app.global_shortcut()` 会 panic。两个模块共用一个注册入口
        // （`shortcuts.rs`），因为插件内部 `unregister_all()` 是全局清空。
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // 更新链路不挂插件：`src/updater/` 自己读 `latest.yml`、自己下载并校验、
        // 自己起安装器（刀 4）。更新源仍写在 `tauri.conf.json` 的
        // `plugins.updater.endpoints`，那里现在只是「清单地址的存放位置」。
        // ── T-087：本地媒体协议（`oc-media://`）──
        //
        // 渲染端 `local-media-url.ts` 生成的地址，S-224 之后落库只存 `filePath`，
        // 显示侧**只能**靠这条协议读盘。壳里此前一次都没注册过，实测本地图片
        // `<img>` 全部 `onerror`（CDP 9334 实测，2026-11-05）。
        //
        // 必须注册在 builder 阶段：WebView2 的拦截器在建 webview 时装配，
        // 放到 `setup` 里注册对已经建出来的窗口不生效。
        .register_uri_scheme_protocol(media::SCHEME, |_ctx, request| {
            // `Origin` 只在跨源请求里带（`<img>` 不带，`fetch` 带）。
            // 拿它决定要不要回 CORS 头 —— 不给 `*`，只对自家 origin 放行，
            // 否则内置浏览器里的任意站点都能按路径读本机媒体文件。
            let origin = request
                .headers()
                .get("origin")
                .and_then(|value| value.to_str().ok());
            media::serve(&request.uri().to_string(), origin)
        })
        // ── T-655：共享应用协议（`wishful://`，与 media 同在 builder 阶段注册）──
        //
        // 主窗口与其它窗口统一加载 `wishful://localhost/<entry>.html`。handler 里
        // 按 path 分流：前端资产壳自己出（`app_protocol` 内按 `tauri::is_dev()` 选
        // 磁盘读 / 内嵌键集合），其余转发 sidecar `extension-js/http`（8s 超时）。
        // 必须在 builder 阶段注册：WebView2 拦截器在建 webview 时装配，setup 里注册不生效。
        .register_asynchronous_uri_scheme_protocol(app_protocol::SCHEME, app_protocol::handle)
        .invoke_handler(tauri::generate_handler![
            bridge::bridge_invoke,
            shortcuts::shortcut_capture_start,
            shortcuts::shortcut_capture_stop,
            first_paint::renderer_ready
        ])
        .setup(move |app| {
            // ── 0. T-655：前端资产自检（缺产物时记 error，不静默白屏）──
            app_protocol::check_startup_assets(app.handle());

            // ── 0.1 单实例锁：必须在起 worker 之前（T-011）──
            boot_worker::claim_instance(app, &data_dir);

            // ── 1. 起 worker，把事件转成 Tauri event 推给前端 ──
            let worker = boot_worker::start(app)?;

            // 内存观测：**不能**在这里起。此刻 WebView2 还没创建（窗口在下面才建），
            // 采样只能抓到壳 + worker + conhost 三个进程，`memory total` 实测只有
            // 121 MB —— 比真实值（约 620 MB）少了 80%。首轮数据一旦落盘，
            // 5 分钟内不会重写，排查时就会拿这个假数字当基线。
            //
            // 真正的起点在窗口构建完成之后（`log::log_line("主窗口已创建")` 附近）。
            let memory = Arc::new(memory::Latest::new());

            // 提前算好：`data_dir` 下面会被 `app.manage` 移走，之后借不到。
            let webview_data_dir = data_dir.join("webview");
            // T-361：旧 UDF（Tauri 兜底目录 `%LOCALAPPDATA%\<identifier>`）里的登录态，
            // 在目标 profile 还全新时整份接管过来。必须赶在建 WebView2 **之前** ——
            // 一旦浏览器进程起来，`Cookies` / LevelDB 全被独占锁住，想抄也抄不动了。
            log::log_line(&legacy_webview_profile::ensure(&webview_data_dir));
            // 剪贴板历史也同理：Store::load 要读盘，得在移走之前拿到路径。
            let clipboard_dir = data_dir.clone();
            // T-177：主窗口快捷键配置同样是「读盘要在 move 之前」。
            let main_window_dir = data_dir.clone();
            // T-175：快捷启动配置，同一个理由。
            let launcher_dir = data_dir.clone();

            app.manage(AppState {
                worker,
                is_dev,
                project_dir: project_dir.to_string(),
                data_dir,
                reverse: reverse::ReversePending::new(),
                memory,
                watchers: fs::Watchers::new(),
                plugin_views: Arc::new(plugin_view::PluginViews::new()),
                panes: pane::Panes::new(),
                sidecar: Arc::new(sidecar::Slot::new()),
                clipboard: Arc::new(clipboard_history::Store::load(&clipboard_dir)),
                clipboard_prev_window: Arc::new(std::sync::atomic::AtomicIsize::new(0)),
                main_window: main_window_config::Store::load(&main_window_dir),
                launcher: launcher::Store::load(&launcher_dir),
                launcher_index: launcher::Index::new(),
                cron: Arc::new(cron_scheduler::Scheduler::new()),
            });
            // T-190：更新链路的状态机自持一份，不塞进 AppState —— 它只被 `updater.rs`
            // 读写，混进大结构里只会让那个结构继续膨胀。
            app.manage(updater::UpdaterState::new());

            // ── 2. 主窗口 + 托盘（T-054 / T-060 / T-067 / T-177 / T-200）──
            let (_window, hidden_start) = boot_window::create(
                app,
                project_dir,
                is_dev,
                dev_url.as_deref(),
                webview_data_dir,
            )?;
            log::log_line("主窗口已创建");

            // ── 2.2 首帧门（T-640 刀 3）──
            // 紧跟着窗口建好就装上：渲染层的 `renderer_ready` 可能来得很快，
            // 迟到一步就会落进「状态不存在」的分支，窗口只能等超时兜底。
            first_paint::install(app.handle(), hidden_start);

            // ── 2.5 崩溃观测（T-247）──
            // 09:32 那次主窗体黑屏是 WebView2 的 browser 进程 `0xc0000005`，
            // 但应用当时什么也没记，只能事后翻 Crashpad。挂上监听，下次崩在日志里
            // 就能看到 kind 和退出码。装不上不致命，install 内部自己记日志。
            // 显式标类型：`WebviewWindow` 同时 `AsRef<Window>` 和 `AsRef<Webview>`，
            // 不标的话 `as_ref()` 有歧义（E0282 / E0283）。
            let main_webview: &tauri::Webview<_> = _window.as_ref();
            webview_watch::install(main_webview);

            // ── 3. 后台服务（必须在窗口之后，见 boot_services.rs 的模块头）──
            boot_services::start(app, is_dev, hidden_start);

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Tauri 启动失败")
        .run(|app, event| {
            // T-150：退出时把 sidecar 停掉。
            //
            // 不靠 `kill_on_drop` 兜底：那个只在 `Child` 被 drop 时生效，而进程正常退出
            // 时 runtime 先没了，drop 顺序不保证。显式 stop 才能把长连接干净断掉 ——
            // 飞书/微信那边收到的是「客户端正常下线」，不是「连接异常中断」。
            if let tauri::RunEvent::Exit = event {
                // T-174：退出前把剪贴板历史刷盘。
                // 不刷的话最后 30 秒（定时刷间隔）内复制的东西会丢。
                clipboard_window::flush_on_exit(app);
                // T-308：显式卸掉低级键盘钩子。进程结束时系统也会收，但显式清理
                // 能让「钩子线程是否卡住」这类问题在日志里留痕，不必靠猜。
                shortcut_hook::uninstall();
                if let Some(state) = app.try_state::<AppState>() {
                    // 同步等待：run 回调不是 async 上下文，用 block_on 把它跑完。
                    // 有 3 秒上限（`Sidecar::shutdown` 内部），不会卡住退出。
                    tauri::async_runtime::block_on(async {
                        state.sidecar.shutdown().await;
                    });
                }
            }
        });
}
