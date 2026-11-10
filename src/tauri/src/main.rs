// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。`fn main()` 单函数约 960 行，把六件事串在一个函数体里：编译期闸门与 AppUserModelID、dev 判定与环境变量落定、单实例锁、日志与启动打点、worker 拉起与管道连接、建窗口并注入 shim。
// 拆分方向：按启动阶段抽出 `boot/identity.rs`（dev 判定 / 数据目录 / 环境变量）、`boot/instance.rs`（单实例锁）、`boot/worker_link.rs`（worker 与管道）、`boot/window.rs`（建窗与 shim 注入），本文件只留顺序编排。
// 未拆原因：这些阶段共享同一串 `Result` 早退与打点上下文，抽出后要传七八个中间值，需要先定义 `BootContext`；属于结构性改动，本轮不混进大文件治理。
// WishfulClaw Tauri 2 壳 —— 真实应用入口。
//
// 与 experiments/tauri-shell 的区别：那个是验证样张，只放测试页；
// 这个加载主仓真实的 React 前端，并把 window.api 桥到同一个 C# worker。
//
// 启动顺序：判定 dev → 起 C# worker → 连 named pipe → 建主窗口并注入 shim。
//
// dev/生产的分界线与 Electron 侧一致（`app.isPackaged` 的等价物）：
//   debug 构建，或显式 `WISHFUL_CLAW_SHELL_DEV=1`  ⇒ dev
//   release 构建                                  ⇒ 生产
// dev 用的是 `.wishful-claw-dev`，跟 electron-vite dev 那份库是同一条数据链路，
// 所以两套壳可以交替打开同一个开发库，互不污染生产。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_changes;
mod bridge;
mod brand;
mod browser_device;
mod channel;
mod clipboard;
mod clipboard_history;
mod clipboard_window;
mod cron;
mod cron_scheduler;
mod desktop;
mod dialog;
mod draft;
mod drag_drop;
mod events;
mod extension;
mod follow_up;
mod fs;
mod git;
mod http;
mod image;
mod image_fetch;
mod image_generate;
mod launcher;
mod log;
mod login_item;
mod main_window_config;
mod mcp;
mod media;
mod memory;
mod memory_organization;
mod nav;
mod notify;
mod pane;
mod plugin_view;
mod reverse;
mod shim;
mod shortcuts;
mod single_instance;
mod sidecar;
mod skills;
mod ssh;
mod startup_trace;
mod sysinfo_channel;
mod terminal;
mod updater;
mod tray;
mod webview_env;
mod worker;

use std::io::Write as _;
use std::sync::{Arc, OnceLock};

use base64::Engine as _;
use bridge::AppState;
use tauri::{Emitter, Manager};

/// 数据目录名。与 `src/shared/data-dir.ts` / `project-dir.ts` 保持字面一致。
///
/// ⚠️ **Tauri 壳不能与 Electron 共用同一个目录**（T-011）。实测过：Electron 生产版
/// 与本壳同时跑，两家各起一个 worker、同时打开同一个 `index.db`（838 MB，WAL），
/// 日志还写进同一个 `logs/YYYY-MM-DD.log`，按 `[main]` 根本分不清是谁。
///
/// 所以本仓用 `.wishful-work`（dev 再带 `-dev`）做**物理隔离**。代价是本仓与
/// 正式版各有一份会话库 —— 这正是想要的：本次是换壳验证，不是两个壳共享状态。
///
/// 历史：T-168 之前叫 `.wishful-claw-tauri` / `.wishful-claw-tauri-dev`，
/// 改名是为了跟主仓产物在路径、进程、注册表上都拉开距离。
const DATA_DIR_NAME: &str = ".wishful-work";
const DEV_DATA_DIR_NAME: &str = ".wishful-work-dev";

/// 正式发行版（Electron，装在 `C:\Program Files\WishfulClaw`）的数据目录。
///
/// **本仓的 Rust 壳永远不许落到这里** —— 它不是正式版的替代品，只是个验证壳，
/// 两者同时打开同一个 `index.db` 的代价（WAL 串行、数据竞争、日志混写）远比
/// 启动失败难查。这个常量存在的唯一用途，就是让守卫能**认出**正式库。
const PROD_DATA_DIR_NAME: &str = ".wishful-claw";

/// 进程级单实例锁。持有到进程退出（`_guard` 由 `main` 持有）。
///
/// 为什么必须有：两个壳实例同时开同一个 `index.db` 时，SQLite 的 WAL 写事务会串行化，
/// 表现不是立刻报错，而是**偶发卡顿 + 数据竞争**，事后极难归因。宁可启动就拒绝。
static INSTANCE_GUARD: OnceLock<std::fs::File> = OnceLock::new();

/// 拿数据目录的单实例锁；已被占用则返回占用进程信息。
///
/// 用 `create_new` 而不是「先 exists 再创建」：后者在两次系统调用之间有竞态窗口。
fn acquire_instance_lock(data_dir: &std::path::Path) -> Result<(), String> {
    if INSTANCE_GUARD.get().is_some() {
        return Ok(());
    }
    std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("无法创建数据目录 {}: {e}", data_dir.display()))?;
    let lock_path = data_dir.join("shell.lock");
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&lock_path)
    {
        Ok(mut file) => {
            let _ = writeln!(
                file,
                "pid={} started={}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
            );
            let _ = INSTANCE_GUARD.set(file);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            // 上次崩溃留下的残锁：没有 owner 进程就是死锁文件，删掉重来。
            // 判断方式只能是读 pid + 探测存活 —— 不做这一步，崩一次就再也起不来。
            let stale = std::fs::read_to_string(&lock_path)
                .ok()
                .and_then(|content| {
                    content
                        .split_whitespace()
                        .find_map(|kv| kv.strip_prefix("pid="))
                        .and_then(|v| v.parse::<u32>().ok())
                })
                .map(|pid| !process_alive(pid))
                .unwrap_or(true);
            if stale {
                let _ = std::fs::remove_file(&lock_path);
                return acquire_instance_lock(data_dir);
            }
            Err(format!(
                "数据目录 {} 已被另一个壳实例占用。\n\
                 同时开两个壳会共写同一个 index.db，请先关掉另一个再启动。\n\
                 确认没有其他实例时，删除 {} 后重试。",
                data_dir.display(),
                lock_path.display()
            ))
        }
        Err(e) => Err(format!("无法创建锁文件 {}: {e}", lock_path.display())),
    }
}

/// 探测进程是否存活。
///
/// 用 `sysinfo` 而不是 `windows-sys` 的 `OpenProcess`：sysinfo 已经是依赖，
/// 而判断一个 pid 存活是否真的要为它多引一个 crate —— 多一个直接依赖就多一份
/// 版本冲突的维护成本，换不来任何行为差异。
fn process_alive(pid: u32) -> bool {
    let Ok(mut sys) = sysinfo::System::new() else {
        // 拿不到系统句柄时保守判定「还活着」：宁可让用户手工删锁文件，
        // 也不要误判成死的、两个实例同时开同一个库。
        return true;
    };
    let target = sysinfo::Pid::from_u32(pid);
    sys.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&[target]),
        true,
        sysinfo::ProcessRefreshKind::nothing(),
    );
    sys.process(target).is_some()
}

/// 把 MessagePack 值包成 Tauri 能发的事件 payload：`{__mpBin: base64}`。
///
/// 渲染端 `api-shim.js` 的 `revive` 见到 `__mpBin` 就还原成 `Uint8Array`，
/// 而 `ipcClient.on` 对 MessagePack 事件**无条件**走 `decodeMessagePackPayload`，
/// 所以这里必须是真字节，不能是 JSON 对象。
fn encode_mp_bin(value: &rmpv::Value) -> Option<serde_json::Value> {
    let mut bytes = Vec::new();
    if let Err(e) = rmpv::encode::write_value(&mut bytes, value) {
        worker::log_line(&format!("事件重编码失败: {e}"));
        return None;
    }
    Some(serde_json::json!({
        "__mpBin": base64::engine::general_purpose::STANDARD.encode(&bytes)
    }))
}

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

    // 必须在建窗口之前设：任务管理器「应用」组、任务栏固定图标、Toast 通知都按
    // AppUserModelID 归组，晚设会让 Windows 先按 exe 路径推断出一个临时组，
    // 表现就是「同一个应用在任务管理器里出现两项」。
    if !brand::set_app_user_model_id() {
        // 不致命：只是归组不生效，不该挡启动。
        eprintln!("[brand] SetCurrentProcessExplicitAppUserModelID 失败，任务栏归组可能异常");
    }

    let is_dev = resolve_is_dev();
    let project_dir = if is_dev { DEV_DATA_DIR_NAME } else { DATA_DIR_NAME };

    // worker 继承本进程环境（`Command` 默认继承），所以在这里设一次就够 ——
    // Electron 侧也是把这两个变量塞进 spawn 的 env，C# 一个字都不用改。
    //
    // T-044（2026-11-05）：这里**必须是覆盖，不能是「不存在才设」**，
    // 而且**必须在 `resolve_data_dir` 之前**。两条都是踩出来的：
    //
    // 从正在运行的正式版 Wishful Claw 派生出来的终端里跑 `npm run dev:tauri` 时，
    // 壳会继承宿主进程的 `WISHFULCLAW_DATA_DIR=C:\Users\<user>\.wishful-claw`。
    // 原来写成 `if var().is_err()` ⇒ 变量存在就跳过 ⇒ **dev 壳直接读正式库**
    // （838 MB、真实会话、真实 API 配置）。更糟的是 `resolve_data_dir` 排在前面、
    // 它自己也读这个变量，于是 `data_dir` 早就定成正式目录，后面再 set_var 也来不及
    // —— 日志、单实例锁、WebView2 数据目录、worker 环境全跟着走正式库。
    //
    // dev 模式的隔离目录是**物理隔离**的一部分（见 DATA_DIR_NAME 注释），
    // 不该被继承来的环境变量旁路掉。要让 worker 指向别处，显式设
    // `WISHFUL_CLAW_DEV_DATA_DIR`，那是有意的行为。
    if is_dev {
        let override_dir = std::env::var("WISHFUL_CLAW_DEV_DATA_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty());
        let dev_dir = match override_dir {
            Some(dir) => std::path::PathBuf::from(dir),
            None => match home_dir() {
                Some(home) => home.join(DEV_DATA_DIR_NAME),
                None => std::path::PathBuf::from(DEV_DATA_DIR_NAME),
            },
        };
        std::env::set_var("WISHFULCLAW_DATA_DIR", &dev_dir);
        std::env::set_var("WISHFULCLAW_PROJECT_DIR", DEV_DATA_DIR_NAME);
    } else {
        // T-165（2026-11-08）：prod 分支原来什么都不设，于是「从正式版派生的终端里
        // 直接双击打包版 exe」会原样继承 `WISHFULCLAW_DATA_DIR=C:\Users\<user>\.wishful-claw`
        // —— 壳和 worker 一起落到正式库上，还会静默改它的 WAL。实测坐实过一次：
        // 装好的包一开，正式库的 `index.db-shm` mtime 就跟着动。
        //
        // 规则与 dev 一致：隔离目录是物理隔离的一部分，不能被继承来的变量旁路。
        // 区别只在后果 —— dev 直接拒绝启动（那是开发路径，坏了立刻要知道），
        // prod 改写回自己的目录并留痕（用户双击就该能起来，不该看见一个退出码）。
        let inherited = std::env::var("WISHFULCLAW_DATA_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(std::path::PathBuf::from);
        let own_dir = match home_dir() {
            Some(home) => home.join(DATA_DIR_NAME),
            None => std::path::PathBuf::from(DATA_DIR_NAME),
        };

        let chosen = match inherited {
            // 显式指定到别处（临时目录、测试库）是有意行为，尊重。
            Some(dir) if !is_prod_library(&dir) => dir,
            Some(dir) => {
                if std::env::var("WISHFULCLAW_ALLOW_SHARED_DATA_DIR").as_deref() == Ok("1") {
                    eprintln!(
                        "[shell] 警告：数据目录指向正式库 {}，但 WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1，按原样使用。",
                        dir.display()
                    );
                    dir
                } else {
                    eprintln!(
                        "[shell] 数据目录被继承到正式库 {}，改写为 {}。\
                         本仓的壳（含装出来的包）只用自己的库；真要共库请设 WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1。",
                        dir.display(),
                        own_dir.display()
                    );
                    own_dir
                }
            }
            None => own_dir,
        };
        std::env::set_var("WISHFULCLAW_DATA_DIR", &chosen);
    }

    // T-051（2026-11-05）：**由启动方声明实例身份**，worker 侧据此拒绝越界。
    //
    // 为什么不能省 —— worker 只看得见环境变量，而环境变量正是从宿主进程继承来的，
    // 也就是说「污染源」和「判断依据」是同一个东西。只靠 worker 自查永远查不出
    // 「我本来是 dev，却被塞了 prod 的路径」。身份必须由**知道自己是谁**的一方喂进来：
    // 这里知道（`is_dev`），Electron 主进程也知道（`app.isPackaged`）。
    //
    // 打包版同样显式写 prod：不写就是「未声明」，而未声明在 C# 侧按 prod 处理 ——
    // 显式写一遍，将来默认值变了也不会静默错位。
    std::env::set_var(
        "WISHFULCLAW_INSTANCE_KIND",
        if is_dev { "dev" } else { "prod" },
    );

    let data_dir = resolve_data_dir(is_dev);

    // T-165（2026-11-08）：**无条件**把解析结果写回环境，不区分 dev / prod。
    //
    // 原来只有 is_dev 分支 set_var，prod 什么都不设，于是打包版出现两条分叉：
    //   壳自己用 ~/.wishful-work（resolve_data_dir 的返回值）
    //   worker 继承不到变量 → C# 回落默认 ~/.wishful-claw（**正式库**）
    // 实测后果：装出来的包一打开就打到正式库，index.db-shm 的 mtime 跟着动，
    // 同时 db/initialize 报 TypeInitialization_Type_NoTypeAvailable，
    // 会话与消息一条都写不进去。
    //
    // 位置必须在 resolve_data_dir **之后**：这里的值才是最终权威值，
    // 前面 dev 分支的 override、prod 的默认值都已经结算完了。
    std::env::set_var("WISHFULCLAW_DATA_DIR", &data_dir);
    std::env::set_var("WISHFULCLAW_PROJECT_DIR", project_dir);

    // 日志尽早初始化：启动阶段（找 worker、连 pipe、建窗口）恰恰是最需要留痕的一段，
    // 晚一步就等于把失败现场丢了。
    log::init(&data_dir);

    // T-185：启动期打点。必须在 `log::init` 之后 —— 打点唯一的价值是落盘，
    // 只在 stdout 上等于关掉终端就没了。装在这里能覆盖到「建窗口 / 连 worker /
    // 首屏 IPC」全部阶段，而这三段正是崩溃窗口（+70~80s）所在。
    startup_trace::install();

    if std::env::var("WISHFUL_CLAW_LOG_LEVEL").is_err() {
        // 与 Electron 一致：dev 用 info，打包版用 warn
        std::env::set_var("WISHFUL_CLAW_LOG_LEVEL", if is_dev { "info" } else { "warn" });
    }

    log::log_line(&format!(
        "{} {} 启动｜模式: {}（tauri::is_dev={}，custom-protocol={}），项目数据目录: {}，全局数据目录: {}",
        brand::PRODUCT_NAME,
        env!("CARGO_PKG_VERSION"),
        if is_dev { "dev" } else { "生产" },
        // 诊断用：`is_dev` 是本壳自己的判定，`tauri::is_dev()` 才是决定窗口加载
        // devUrl 还是 dist-renderer 的那个。两者不一致时日志一眼就能看出来。
        tauri::is_dev(),
        cfg!(feature = "custom-protocol"),
        project_dir,
        std::env::var("WISHFULCLAW_DATA_DIR").unwrap_or_else(|_| "(worker 默认)".into())
    ));

    let dev_url = std::env::var("WISHFUL_CLAW_DEV_URL").ok().filter(|v| !v.trim().is_empty());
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
        // 应用更新（T-190）。同样必须在 builder 阶段注册 —— `app.updater()` 读插件
        // 注册时塞进来的 state，漏了它四条 `update:*` 会全部报 `plugin updater not found`。
        // 更新源与公钥在 `tauri.conf.json` 的 `plugins.updater` 里。
        .plugin(tauri_plugin_updater::Builder::new().build())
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
        .invoke_handler(tauri::generate_handler![bridge::bridge_invoke])
        .setup(move |app| {
            // ── 0. 单实例锁：必须在起 worker 之前 ──
            //
            // worker 一启动就会打开 `index.db`，那之后再检测「已被占用」已经晚了 ——
            // 库已经有两个写入者（T-011）。放在 `setup` 里是因为这里才有 `app` 句柄，
            // 而 release 构建没有控制台，必须弹窗才能让用户看见原因。
            if let Err(e) = acquire_instance_lock(&data_dir) {
                // ── T-086：能唤醒就唤醒，别弹错误框 ──
                //
                // 兄弟的实测路径：点 X → 窗口藏进托盘 → Win11 把图标收进溢出区
                // → 用户找不着 → 再双击 exe。原来这里直接弹「已被另一个壳实例占用」
                // 然后 exit(1)，观感就是「关了就再也打不开」。
                //
                // 锁失败有两种完全不同的原因，必须分开处理：
                //   ① 真有个活着的实例在跑 ⇒ 敲事件让它把窗口亮出来，然后自己安静退出；
                //   ② 事件敲不中 ⇒ 锁是崩溃残留（`process_alive` 那一套判定有盲区，
                //      比如 pid 被系统复用），仍然弹原来的错误框，让人能看见原因。
                // 判据用的是「事件在不在」，不是「锁文件在不在」—— 后者正好是被怀疑的对象。
                let event = single_instance::event_name(&data_dir);
                if single_instance::signal_existing(&event) {
                    log::log_line(&format!("检测到已有实例，已请求其显示窗口（{event}），本进程退出"));
                    std::process::exit(0);
                }

                log::log_line(&format!("启动中止: {e}"));
                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                app.dialog()
                    .message(e)
                    .title(&format!("{} 无法启动", brand::WINDOW_TITLE))
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                std::process::exit(1);
            }

            // 拿到锁 ⇒ 本进程是唯一实例 ⇒ 起监听线程，等后续「双击 exe」的唤醒请求。
            // 顺序不能反：先建事件再拿锁的话，两个实例会互相把对方的事件覆盖掉。
            {
                let handle = app.handle().clone();
                single_instance::install_listener(single_instance::event_name(&data_dir), move || {
                    log::log_line("收到二次启动唤醒请求");
                    reveal_main_window(&handle);
                });
            }

            // ── 1. 起 worker，把事件转成 Tauri event 推给前端 ──
            //
            // 反向请求（browser / 桌面 / 审批 / 渲染端工具…）是 worker 用**事件**发上来的，
            // 但 worker 会一直 await 回执，而回执只能由壳以 `agent/reverse-response`
            // **请求**送回。sink 必须在 worker 之前构造，所以先留一个槽、等 worker 起来回填。
            let worker_slot: Arc<OnceLock<Arc<worker::Worker>>> = Arc::new(OnceLock::new());
            let slot_for_sink = Arc::clone(&worker_slot);

            let handle = app.handle().clone();
            let sink: worker::EventSink = Arc::new(move |event: String, frame: rmpv::Value, raw: &[u8]| {
                // `agent/stream` 必须原样送 MessagePack 字节：渲染层
                // `agent-stream-receiver.ts` 订阅 `agent:stream:msgpack`，拿到的就是
                // 原始字节，自己用 decodeMulti 拆 envelope（一次 IPC 可以拼多个）。
                // Tauri 的 event payload 只能是 JSON，所以包成 `{ __mpBin: base64 }`，
                // 由 shim 的 revive 在渲染层还原成 Uint8Array。
                //
                // T-050（2026-11-05）：直接用 `worker.rs` 递上来的**原始字节**，
                // 不再把 `frame` 重新 `write_value` 编码一遍。这条帧可以到十几 MB
                // （会话里攒了截图时），而 `dispatch` 已经为它跳过了解码整棵树 ——
                // 再编码回去就是纯白做。`frame` 在这条分支上按约定是 `Nil`。
                if event == "agent/stream" {
                    let payload = serde_json::json!({
                        "__mpBin": base64::engine::general_purpose::STANDARD.encode(raw)
                    });
                    if let Err(e) = handle.emit("agent:stream:msgpack", payload) {
                        worker::log_line(&format!("emit agent:stream 失败: {e}"));
                    }
                    return;
                }

                // 反向请求必须回执，否则 worker 永久 await —— 见 reverse.rs。
                if event == "agent/reverse-request" {
                    reverse::handle_reverse_request(&handle, &slot_for_sink, &frame);
                    return;
                }

                // 事件留痕：Electron 侧靠主进程的分发表分发，壳这边全靠这几行日志判断
                // 「卡在哪一步」。stream 已经提前 return，这里频率很低，不会刷屏。
                worker::log_line(&format!("事件 {event}"));

                // 其余事件：worker 侧用 `/`（`global/task-changed`），渲染层订阅用
                // `:`（`global:task-changed`）—— 与 Electron 主进程的转发口径一致。
                //
                // ⚠️ 必须区分「MessagePack 事件」和「普通 JSON 事件」：
                // 渲染端 `ipcClient.on` 对名单内的 channel 会订阅 `xxx:msgpack` 并
                // **无条件按 MessagePack 解码**。发裸 JSON 它解不开，而且不报错 ——
                // 表现就是「实时推送全都不更新」。名单见 `events.rs`。
                let name = events::to_renderer_event(&event);
                let params = match &frame {
                    rmpv::Value::Map(entries) => entries
                        .iter()
                        .find(|(k, _)| k.as_str() == Some("params"))
                        .map(|(_, v)| v.clone())
                        .unwrap_or_else(|| rmpv::Value::Map(vec![])),
                    _ => rmpv::Value::Nil,
                };
                let payload = if events::is_messagepack_event(&event.replace('/', ":")) {
                    match encode_mp_bin(&params) {
                        Some(p) => p,
                        None => return,
                    }
                } else {
                    bridge::mp_to_json(&params)
                };
                if let Err(e) = handle.emit(&name, payload) {
                    worker::log_line(&format!("emit `{name}` 失败: {e}"));
                }
            });

            let worker = match worker::Worker::start(sink) {
                Ok(w) => {
                    // 回填给 sink：反向请求回执要用它发 `agent/reverse-response`。
                    let _ = worker_slot.set(Arc::clone(&w));
                    worker::log_line("worker 就绪");
                    w
                }
                Err(e) => {
                    // 起不来也要把窗口开出来 —— 前端会显示连接失败，
                    // 比一个黑屏没有任何信息强。
                    worker::log_line(&format!("worker 启动失败: {e}"));
                    return Err(Box::new(std::io::Error::other(e)));
                }
            };

            // 内存观测：**不能**在这里起。此刻 WebView2 还没创建（窗口在下面才建），
            // 采样只能抓到壳 + worker + conhost 三个进程，`memory total` 实测只有
            // 121 MB —— 比真实值（约 620 MB）少了 80%。首轮数据一旦落盘，
            // 5 分钟内不会重写，排查时就会拿这个假数字当基线。
            //
            // 真正的起点在窗口构建完成之后（`log::log_line("主窗口已创建")` 附近）。
            let memory = Arc::new(memory::Latest::new());

            // 提前算好：`data_dir` 下面会被 `app.manage` 移走，之后借不到。
            let webview_data_dir = data_dir.join("webview");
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
                main_window: main_window_config::Store::load(&main_window_dir),
                launcher: launcher::Store::load(&launcher_dir, is_dev),
                launcher_index: launcher::Index::new(),
                cron: Arc::new(cron_scheduler::Scheduler::new()),
            });
            // T-190：更新链路的状态机自持一份，不塞进 AppState —— 它只被 `updater.rs`
            // 读写，混进大结构里只会让那个结构继续膨胀。
            app.manage(updater::UpdaterState::new());

            // ── 2. 主窗口：无系统边框，标题栏由前端 TitleBar 自己画 ──
            //
            // T-067：dev 地址解析成 `Url` 后**两个地方要用** —— 建窗口的 WebviewUrl，
            // 以及导航守卫判断「这算不算自家页面」。解析失败直接报错，不要静默降级
            // 成生产模式：那会让 dev 壳去加载内嵌产物，排查时误导性极强。
            let dev_origin: Option<tauri::Url> = match dev_url.as_deref() {
                Some(u) => Some(
                    u.parse::<tauri::Url>()
                        .map_err(|e| format!("WISHFUL_CLAW_DEV_URL 非法: {e}"))?,
                ),
                None => None,
            };

            let url = match dev_origin.as_ref() {
                Some(parsed) => tauri::WebviewUrl::External(parsed.clone()),
                None => tauri::WebviewUrl::App("index.html".into()),
            };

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
                // T-177：`--hidden` 启动时窗口建出来就是藏着的。
                //
                // 用 `visible(false)` 而不是「建完再 hide()」：后者会让窗口先闪一下
                // 再消失，用户看到的是「打开了又关了」，比不显示更让人困惑。
                .visible(!hidden_start)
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
                // ── T-067：顶层导航守卫（主仓 `index.ts:189` 的 will-navigate 对应物）──
                //
                // ⚠️ 这个回调**初始加载也会触发**。`decide()` 里必须放行 dev origin 与
                // `tauri.localhost`，否则壳直接白屏 —— 这是最容易写错的一处。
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
                // 主仓 `index.ts:176` 的 `setWindowOpenHandler` 对应物。wry 在**没有**
                // 这个 handler 时会走 WebView2 默认逻辑，也就是真弹一个新窗口 ——
                // 那个窗口没有 shim 也没有能力面，纯粹是泄漏。
                //
                // 一律 `Deny` 后交系统浏览器，与主仓 `return { action: 'deny' }` 同语义。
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

            // ── T-061：最小化期间冻结 WebView2 bounds，页面完全感知不到 ──
            //
            // 反复打补丁的教训（T-060 / v3 / v4 / v5 一共四轮）：
            //   症状一直是「最小化→恢复后聊天滚动位置丢失、内容高度重算、hover 卡死」。
            //   每一轮都在「症状出现之后」补救（冻结 scrollTop / 禁言窗口 / 写回 /
            //   SetBounds / 补 mousemove），越补越乱 —— 因为**根因从来没被拿掉**。
            //
            // 真正的根因链：
            //   1. 最小化 → DefWindowProc 把宿主窗口尺寸设为 0×0（或极小占位）；
            //   2. tao 的 WM_SIZE 处理照常把新尺寸转发给 wry；
            //   3. wry 对每个 resize 调 ICoreWebView2Controller::put_Bounds；
            //   4. WebView2 内部按新 bounds 重排 → 页面收到 144×18 的 viewport；
            //   5. 渲染层的 ResizeObserver / 虚拟列表按 144×18 重算：
            //      行被卸载 → 内容高度骤减 → 浏览器把 scrollTop 钳到底；
            //   6. 恢复后 144×18 → 1440×940，行补回来，但 scrollTop 已钳死，
            //      于是表现为「拉到底 / 重刷 / 高度重算」。
            //   SetIsVisible(false) 挡的是第 4 步的「绘制」，挡不住「排版」——
            //   所以页面照样收到小视口，前端照样重算。这也是为什么之前加
            //   SetBounds 补救之后仍不对：那只是恢复之后又调了一次 bounds，
            //   中间那一次致命的重排已经发生了。
            //
            // 正确做法：**在第 3 步之前把尺寸变化吃掉**，让 put_Bounds 从头到尾
            // 拿到的都是最小化之前的真实客户区。页面收不到任何 resize，
            // 第 4/5/6 步全部不会发生 —— 滚动位置天然不动，前端不需要一行补丁。
            //
            // 实现：拦 WM_SIZE。SIZE_MINIMIZED（以及尺寸退化成 0×0 / 极小的情形）
            // 一律不往下发，改为把 webview 的 bounds 重新钉成「最小化前的客户区」；
            // 恢复后的第一个真实尺寸 WM_SIZE 正常放行（此时 tao/wry 会自己算对）。
            // 另拦 WM_GETMINMAXINFO 之外的最小化路径不需要动 —— 最小化本身仍交给
            // 系统默认处理（任务栏图标保留，与 Electron 行为一致）。
            {
                use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};

                static SUBCLASS_ID: AtomicUsize = AtomicUsize::new(0x060_061);
                // 最小化前的 webview 客户区尺寸（cw, ch 打包成 isize）。0 表示还没记录。
                static FROZEN_SIZE: AtomicIsize = AtomicIsize::new(0);
                // T-062：是否处于「最小化期间」。用于在所有恢复路径上清一次残留 hover，
                // 同时保证普通 resize（拖边）不会误清。
                static WAS_MINIMIZED: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);

                #[link(name = "comctl32")]
                unsafe extern "system" {
                    fn SetWindowSubclass(
                        hwnd: *mut std::ffi::c_void,
                        pfn_subclass: unsafe extern "system" fn(
                            *mut std::ffi::c_void, u32, usize, isize, usize, usize,
                        ) -> isize,
                        id_subclass: usize,
                        ref_data: usize,
                    ) -> i32;
                    fn DefSubclassProc(
                        hwnd: *mut std::ffi::c_void, msg: u32, wparam: usize, lparam: isize,
                    ) -> isize;
                }

                unsafe extern "system" fn t061_subclass_proc(
                    hwnd: *mut std::ffi::c_void,
                    msg: u32,
                    wparam: usize,
                    lparam: isize,
                    _id: usize,
                    data: usize,
                ) -> isize {
                    const WM_SIZE: u32 = 0x0005;
                    const WM_SYSCOMMAND: u32 = 0x0112;
                    const SIZE_MINIMIZED: usize = 1;
                    const SC_MINIMIZE: usize = 0xF020;
                    const SC_MAXIMIZE: usize = 0xF030;
                    const SC_RESTORE: usize = 0xF120;

                    #[link(name = "user32")]
                    unsafe extern "system" {
                        fn GetClientRect(hwnd: *mut std::ffi::c_void, rect: *mut i32x4) -> i32;
                        fn IsIconic(hwnd: *mut std::ffi::c_void) -> i32;
                        fn EnumChildWindows(
                            hwnd: *mut std::ffi::c_void,
                            cb: unsafe extern "system" fn(*mut std::ffi::c_void, isize) -> i32,
                            lparam: isize,
                        ) -> i32;
                        fn GetClassNameW(
                            hwnd: *mut std::ffi::c_void,
                            buf: *mut u16,
                            max: i32,
                        ) -> i32;
                        fn PostMessageW(
                            hwnd: *mut std::ffi::c_void,
                            msg: u32,
                            wparam: usize,
                            lparam: isize,
                        ) -> i32;
                    }
                    // RECT 的字段顺序（left, top, right, bottom）与这里只关心宽高的用法一致。
                    #[repr(C)]
                    struct i32x4(i32, i32, i32, i32);

                    // ── T-062：恢复后清除 Chromium 残留的 :hover ──
                    //
                    // 复现：鼠标悬停在最小化按钮上 → 最小化 → 恢复 → 按钮仍是 hover 样式
                    // （鼠标其实已不在上面），必须二次移入再移出才消失，且等多久都不会自己好。
                    //
                    // 根因：Chromium 的 hover 状态由「鼠标进入/离开」驱动。最小化的那一下
                    // 窗口被系统夺走，WM_MOUSEMOVE / WM_MOUSELEAVE 全部断掉，Chromium 收不到
                    // 「离开」信号，于是把最后一次命中结果（悬停在最小化按钮）一直保留着。
                    // 它靠下一个鼠标事件纠正 —— 而用户点了任务栏，光标根本不在窗口上，
                    // 于是这个"下一个事件"迟迟不来。
                    //
                    // 修法：恢复时往渲染窗口投一个**落在视口之外**的 WM_MOUSEMOVE(-100,-100)。
                    // Chromium 命中测试不到任何元素 → 清空 hover。用视口外坐标而不是读真实
                    // 光标位置，是因为点任务栏时 GetCursorPos 拿到的位置在不同显示器/DPR 下
                    // 换算容易出错，而"视口外"这个语义永远成立。
                    //
                    // 注意：只碰 Chrome_RenderWidgetHostHWND 这个子窗口。发给 WRY_WEBVIEW
                    // 或宿主窗口没用 —— 事件被 Chromium 自己的宿主层吞掉，到不了渲染层。
                    unsafe fn clear_stale_hover(hwnd: *mut std::ffi::c_void) {
                        unsafe extern "system" fn find_render_host(
                            child: *mut std::ffi::c_void,
                            out: isize,
                        ) -> i32 {
                            // T-185：`GetClassNameW` 在缓冲区不够时返回**所需长度**，
                            // 不是「实际写入长度」。直接 `&buf[..n]` 就是越界读，
                            // 越界到堆上会写坏相邻块 —— 这正是 `0xc0000374` 的形态。
                            // 先夹到缓冲区大小再切片。
                            const CAP: usize = 64;
                            let mut buf = [0u16; CAP];
                            let n = GetClassNameW(child, buf.as_mut_ptr(), CAP as i32);
                            if n > 0 {
                                let len = (n as usize).min(CAP);
                                let name = String::from_utf16_lossy(&buf[..len]);
                                if name == "Chrome_RenderWidgetHostHWND" {
                                    *(out as *mut *mut std::ffi::c_void) = child;
                                    return 0; // 找到即停
                                }
                            }
                            1
                        }

                        let mut host: *mut std::ffi::c_void = std::ptr::null_mut();
                        EnumChildWindows(
                            hwnd,
                            find_render_host,
                            &mut host as *mut *mut std::ffi::c_void as isize,
                        );
                        if host.is_null() {
                            return;
                        }
                        // (-100, -100) 打包进 lparam：低 16 位 x、高 16 位 y（补码）。
                        let lx = (-100i32 as u32 & 0xFFFF) as isize;
                        let ly = ((-100i32 as u32 & 0xFFFF) as isize) << 16;
                        PostMessageW(host, 0x0200, 0, lx | ly);
                    }

                    // 把 webview 的 bounds 钉成给定尺寸（位置保持 0,0）。
                    unsafe fn pin_bounds(
                        controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
                        cx: i32,
                        cy: i32,
                    ) {
                        let bounds = windows::Win32::Foundation::RECT {
                            left: 0,
                            top: 0,
                            right: cx,
                            bottom: cy,
                        };
                        let _ = controller.SetBounds(bounds);
                    }

                    if data == 0 {
                        return DefSubclassProc(hwnd, msg, wparam, lparam);
                    }
                    let controller = &*(data
                        as *const webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller);

                    // 最小化前记录真实客户区（只在窗口可见且非最小化时记录，避免
                    // 把 0×0 的退化尺寸当成基准）。
                    let remember_client_size = || {
                        if IsIconic(hwnd) != 0 {
                            return;
                        }
                        let mut rc = i32x4(0, 0, 0, 0);
                        if GetClientRect(hwnd, &mut rc) != 0 && rc.2 > 0 && rc.3 > 0 {
                            let packed = ((rc.2 as isize) << 16) | (rc.3 as isize & 0xFFFF);
                            FROZEN_SIZE.store(packed, Ordering::Relaxed);
                        }
                    };

                    if msg == WM_SYSCOMMAND {
                        let cmd = wparam & 0xFFF0;
                        if cmd == SC_MINIMIZE || cmd == SC_MAXIMIZE {
                            // 记录「最小化之前」的真实尺寸，随后照常放行让窗口最小化。
                            remember_client_size();
                        }
                        let r = DefSubclassProc(hwnd, msg, wparam, lparam);
                        if cmd == SC_MINIMIZE {
                            WAS_MINIMIZED.store(true, Ordering::Relaxed);
                        }
                        // T-062：恢复后清一次残留 hover。这里只是兜底 —— 主路径在 WM_SIZE
                        // （点任务栏还会走 SC_RESTORE，两条路都覆盖）。
                        if cmd == SC_RESTORE && WAS_MINIMIZED.swap(false, Ordering::Relaxed) {
                            clear_stale_hover(hwnd);
                        }
                        return r;
                    }

                    if msg == WM_SIZE {
                        // 最小化事件：**不往下传**。tao/wry 因此不会调 put_Bounds，
                        // 页面完全看不到尺寸变化。
                        if wparam == SIZE_MINIMIZED {
                            WAS_MINIMIZED.store(true, Ordering::Relaxed);
                            remember_client_size();
                            // 但 webview 自己的子窗口仍可能被系统改尺寸 —— 补一次 pin，
                            // 保证页面视口停在最小化前的真实值。
                            let packed = FROZEN_SIZE.load(Ordering::Relaxed);
                            if packed != 0 {
                                let cx = ((packed >> 16) & 0xFFFF) as i32;
                                let cy = (packed & 0xFFFF) as i32;
                                pin_bounds(controller, cx, cy);
                            }
                            return 0;
                        }
                        // 退化尺寸（0×0 或极小，最小化/还原过程中的中间态）：同样吃掉。
                        let cx = (lparam & 0xFFFF) as i32;
                        let cy = ((lparam >> 16) & 0xFFFF) as i32;
                        if cx <= 1 || cy <= 1 {
                            let packed = FROZEN_SIZE.load(Ordering::Relaxed);
                            if packed != 0 && IsIconic(hwnd) != 0 {
                                let fx = ((packed >> 16) & 0xFFFF) as i32;
                                let fy = (packed & 0xFFFF) as i32;
                                pin_bounds(controller, fx, fy);
                                return 0;
                            }
                        }
                        // 正常尺寸变化：放行，并记下新尺寸供下次最小化冻结。
                        let r = DefSubclassProc(hwnd, msg, wparam, lparam);
                        if cx > 1 && cy > 1 {
                            let packed = ((cx as isize) << 16) | (cy as isize & 0xFFFF);
                            FROZEN_SIZE.store(packed, Ordering::Relaxed);
                            // T-062：从最小化恢复上来的第一个真实尺寸 —— 此刻清残留 hover。
                            // 用 swap 保证一次最小化只清一次（拖边改尺寸不会误触发，
                            // 因为没有经历 SIZE_MINIMIZED）。
                            if WAS_MINIMIZED.swap(false, Ordering::Relaxed) {
                                clear_stale_hover(hwnd);
                            }
                        }
                        return r;
                    }

                    DefSubclassProc(hwnd, msg, wparam, lparam)
                }

                let hwnd_ptr = window.hwnd().map(|h| h.0).unwrap_or(std::ptr::null_mut());
                if hwnd_ptr.is_null() {
                    crate::log::log_line("[T-061] hwnd 为空，subclass 未安装");
                } else {
                    let hwnd_usize = hwnd_ptr as usize;
                    window.with_webview(move |platform| {
                        let controller = platform.controller();
                        // 存 `Box<ICoreWebView2Controller>` 并把裸指针交给 subclass。
                        //
                        // T-185 查过这里：`controller()` 返回的是 COM 接口的**引用计数克隆**
                        // （wry `lib.rs:2381` `self.controller.clone()`），所以指针本身不会悬垂；
                        // `into_raw` 之后没有 `from_raw` 确实泄漏一个 Box + 一份 COM 引用，
                        // 但建窗只跑一次、泄漏量恒定，**不是堆损坏的来源**。
                        // 结论记在这里，避免下次又从头查一遍；没有改动是因为改了要处理
                        // 释放时机（subclass 至今没有 RemoveWindowSubclass 的落点），
                        // 收益（几十字节）远小于改错的风险。
                        let data = Box::into_raw(Box::new(controller)) as usize;
                        unsafe {
                            SetWindowSubclass(
                                hwnd_usize as *mut std::ffi::c_void,
                                t061_subclass_proc,
                                SUBCLASS_ID.load(Ordering::Relaxed),
                                data,
                            );
                        }
                        crate::log::log_line("[T-061] subclass 已安装（bounds 冻结）");
                    })?;
                }
            }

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

            log::log_line("主窗口已创建");

            // sidecar 推的事件要靠它转给渲染层（`sidecar.rs::dispatch_incoming`）。
            // 窗口建完才注入 ⇒ 之前到达的事件会丢，但那时窗口不存在，
            // 推过去也没人订阅。注入点放这里是为了让日志顺序能反映真实时序。
            sidecar::attach_app(app.handle().clone());

            // 到这里 WebView2 的进程才齐（浏览器 / GPU / 网络 / 存储 / 渲染）。
            // 监控放在窗口之后，首轮采样就是完整画像，不会把 121 MB 当成基线。
            if let Some(state) = app.try_state::<AppState>() {
                log::log_line(&format!(
                    "worker pipe: {}｜当前项目目录: {}",
                    state.worker.endpoint(),
                    state.project_dir
                ));
                memory::start_monitor(
                    Arc::clone(&state.memory),
                    Arc::clone(&state.worker),
                    state.data_dir.clone(),
                );
                // T-082：每日记忆整理的调度器。**必须在这里起**，不能在
                // `AppState` 之前 —— 它要靠 `state.data_dir` 读渲染层持久化的设置。
                // 早起的唯一后果是首轮读到空目录、按默认值（每日 00:00）算，
                // 但那时设置页可能还没写盘，属于假阴性。
                memory_organization::install(app.handle().clone(), state.data_dir.clone());
                // T-088：会话跟进调度器。它只依赖 worker（表在 worker 那边），
                // 不读渲染层设置，所以放这里纯粹是「跟其它后台循环摆一起」。
                follow_up::install(app.handle().clone(), Arc::clone(&state.worker));

                // T-192：定时任务调度器。渲染层的执行引擎（`cron-runtime.ts`）一直
                // 在监听 `cron:fire`，但壳这边从来没人发 —— 自动化页因此整页静默失效。
                // 必须和 `AppState` 共用同一份 `Scheduler`：`cron:run-complete`
                // 要靠它确认回执对应的 fireId 真是我们发的。
                cron_scheduler::install(
                    app.handle().clone(),
                    Arc::clone(&state.worker),
                    Arc::clone(&state.cron),
                );

                // T-191：sidecar 空闲回收。槽里那个 Node 进程实测 60–100 MB，
                // 渠道不跑的时候没理由常驻 ——「懒启动」省下的内存不能因为
                // 一次失败的 `plugin:start` 就永久还回去。
                sidecar::install_idle_reclaimer(Arc::clone(&state.sidecar));

                // ── T-174 / T-177：全局快捷键 ──
                //
                // 顺序：先注册快捷键，再起捕获线程。
                // 反过来的话，用户在捕获线程起完、快捷键还没注册的那一瞬间按
                // `Ctrl+Shift+V` 什么都不会发生，看起来像功能没上。
                //
                // T-177：**一个入口注册两组键位**（剪贴板 + 主窗口）。不能分两次调 ——
                // 插件内部 `unregister_all()` 是全局清空，后注册的会把先注册的抹掉。
                //
                // 失败**不阻断**：`Ctrl+Shift+V` 常被输入法占用，注册失败只记日志。
                // 用户还能从设置面板换成别的键位。
                let applied = shortcuts::apply(app.handle());
                if !applied.clipboard_ok || !applied.main_window_ok {
                    log::log_line("快捷键未全部注册成功（见上方日志）");
                }
                let accelerators = state.clipboard.config().accelerators;
                // 捕获线程起来后就在后台一直转，直到进程退出。
                clipboard_window::install_capture(app.handle().clone());
                log::log_line(&format!(
                    "剪贴板已就绪：{} 条历史，快捷键 {:?}",
                    state.clipboard.snapshot().len(),
                    accelerators
                ));
                log::log_line(&format!(
                    "主窗口快捷键：enabled={} accelerators={:?} 隐藏启动={}",
                    state.main_window.config().enabled,
                    state.main_window.config().accelerators,
                    state.main_window.config().hide_window_on_launch
                ));
            } else {
                log::log_line("内存监控未启动：AppState 不可用");
            }

            // T-070 ③ / T-177：开机自启条目每次启动重写一遍。
            // 注册表里那条是**一条写死的命令行**，不是对我们配置的引用 ——
            // exe 换路径（T-053 把 exe 改名为 wishful-work.exe，老条目现在指向
            // 一个不存在的文件）或者条目建于 `--hidden` 之前（参数不全），
            // 都只能靠重写纠正，否则用户开机会得到「什么都没启动」而开关显示为开。
            // 只在已经开启时重写：不能替用户创建他没要求的自启项。
            let hide_on_launch = app
                .try_state::<AppState>()
                .map(|state| state.main_window.config().hide_window_on_launch)
                .unwrap_or(false);
            login_item::reconcile(app.handle(), hide_on_launch);

            // ── T-177：静默启动的告知 ──
            //
            // 窗口建出来是藏着的（见上面 `.visible(!hidden_start)`），用户双击图标后
            // 屏幕上什么都没发生 —— 与「启动失败」在观感上无法区分。主仓
            // `main-window-visibility.ts::notifyHiddenStartup` 为此弹一条通知，
            // 文案也是同一句。
            if hidden_start {
                log::log_line("以 --hidden 启动：主窗口保持隐藏，仅托盘可见");
                notify::show_from_json(
                    app.handle(),
                    &serde_json::json!({
                        "title": brand::display_name(is_dev),
                        "body": "已在后台启动，点击托盘图标可打开主窗口。",
                    }),
                );
            }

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

// ───────────────────────── 反向请求 ─────────────────────────
//
// worker → 壳的反向请求分三路（渲染端 / 主进程 method / 桌面控制），全部落在
// `reverse.rs`；本文件只负责把事件转过去。为什么必须保证回执，见那个文件的模块注释。

/// 把主窗口亮出来并抢到前台（T-086）。
///
/// 语义对齐主仓 `src/main/main-window-visibility.ts` 的 `revealMainWindow`：
/// `show → unminimize → focus`，三步缺一不可。
///
/// - 只 `show()` 不 `set_focus()`：窗口会出现在任务栏但**不在最前**，用户以为
///   双击没反应（老程序最常见的那种"要再点一下"）。
/// - 只 `unminimize()` 不 `show()`：窗口确实从最小化恢复，但如果它是被
///   `hide()` 藏起来的（点 X 走的就是这条），仍然是全屏空白 —— 那是两条独立的状态。
///
/// 失败只记日志：这几个操作在窗口已销毁时会返回 Err，而窗口销毁本就意味着
/// 不该再有人来叫它。
fn reveal_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        log::log_line("唤醒请求到达，但主窗口不存在");
        return;
    };
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    log::log_line("主窗口已恢复到前台");
}

/// debug 构建即 dev；release 构建可用环境变量强制成 dev（做灰度验证时用）。
fn resolve_is_dev() -> bool {
    if cfg!(debug_assertions) {
        return true;
    }
    matches!(
        std::env::var("WISHFUL_CLAW_SHELL_DEV").as_deref(),
        Ok("1") | Ok("true")
    )
}

/// 数据目录绝对路径。环境变量优先（main 里 dev 模式已经设过一次），
/// 否则回落 `%USERPROFILE%\.wishful-claw[-dev]`。settings / ai-provider 这些
/// 落盘能力都挂在这下面，必须与 Electron 侧同一份，否则两套壳读到两套配置。
fn resolve_data_dir(is_dev: bool) -> std::path::PathBuf {
    let dir = match std::env::var_os("WISHFULCLAW_DATA_DIR") {
        Some(dir) => std::path::PathBuf::from(dir),
        None => {
            let name = if is_dev {
                DEV_DATA_DIR_NAME
            } else {
                DATA_DIR_NAME
            };
            home_dir()
                .map(|home| home.join(name))
                .unwrap_or_else(|| std::path::PathBuf::from(name))
        }
    };

    // 兜底守卫（T-044 建立，T-165 修正）：解析结果**一律不许**是正式库。
    //
    // T-044 当年写的是 `home.join(DATA_DIR_NAME)` —— 那比的是 `.wishful-work`，
    // 跟正式库 `.wishful-claw` 根本不是同一个目录，**守卫等于没有**。一直在生效的
    // 只是 main 里那道「dev 主动覆盖环境变量」，它挡不住 prod，也挡不住有人
    // 显式把 `WISHFUL_CLAW_DEV_DATA_DIR` 设成正式库路径。
    //
    // 现在改成比 `PROD_DATA_DIR_NAME`，并且 dev / prod 都拦：
    //   dev  ⇒ 拒绝启动。开发路径踩正式库是隔离失效的明确信号，必须立刻知道。
    //   prod ⇒ 改写回自己的目录。用户双击就得能起，不能弹一个退出码。
    //
    // 比的是「目录是否等价」而不是 canonicalize 成功与否 —— 正式库可能压根不存在
    // （没装正式版），而守卫恰恰要在那种时候也生效。
    if is_prod_library(&dir) {
        let own_name = if is_dev { DEV_DATA_DIR_NAME } else { DATA_DIR_NAME };
        let own_dir = match home_dir() {
            Some(home) => home.join(own_name),
            None => std::path::PathBuf::from(own_name),
        };
        if is_dev {
            eprintln!(
                "[shell] 拒绝启动：dev 模式解析到正式数据目录 {}。\
                 这是隔离失效的信号，请检查 WISHFULCLAW_DATA_DIR / WISHFUL_CLAW_DEV_DATA_DIR。",
                dir.display()
            );
            std::process::exit(2);
        }
        eprintln!(
            "[shell] 解析到正式库 {}，改用 {}。",
            dir.display(),
            own_dir.display()
        );
        return own_dir;
    }

    dir
}

/// 这个路径是不是正式发行版的数据目录。
fn is_prod_library(dir: &std::path::Path) -> bool {
    match home_dir() {
        Some(home) => same_path(dir, &home.join(PROD_DATA_DIR_NAME)),
        None => false,
    }
}

/// 两个路径是否指向同一目录。
///
/// 能 canonicalize 就用它（大小写、`..`、短名都归一到真实路径），失败就退化成
/// 字符串归一（反斜杠统一 + 去尾部斜杠 + 小写）。不能因为「路径还不存在」就
/// 放过 —— 继承来的正式库路径在没装正式版的机器上正是这个状态。
fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
    fn norm(p: &std::path::Path) -> String {
        let resolved = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        resolved
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    }
    norm(a) == norm(b)
}

fn home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
}
