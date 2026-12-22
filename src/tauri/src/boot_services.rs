//! 窗口建好之后才起的后台服务（T-070 / T-082 / T-088 / T-174 / T-177 / T-191 / T-192）。
//!
//! ## 为什么必须等窗口
//!
//! `memory::start_monitor` 要采 WebView2 的浏览器 / GPU / 网络 / 存储 / 渲染五个进程，
//! 窗口没建出来时只能抓到壳 + worker + conhost，实测 121 MB —— 比真实值少 80%。
//! 首轮数据落盘后 5 分钟不重写，排查时会拿这个假数字当基线。
//!
//! 其余几个（记忆整理 / 会话跟进 / 定时任务 / 剪贴板捕获）跟着一起挪，
//! 纯粹是「跟其它后台循环摆一起」——一个地方起，一个地方停，不用满文件找。
//!
//! ## 静默启动的告知也在这里（T-177）
//!
//! 窗口建出来是藏着的，用户双击图标后屏幕上什么都没发生 —— 与「启动失败」
//! 在观感上无法区分。旧实现 `main-window-visibility.ts::notifyHiddenStartup`
//! 为此弹一条通知，文案也是同一句。

use std::sync::Arc;

use tauri::Manager;

use crate::brand;
use crate::bridge::AppState;
use crate::clipboard_window;
use crate::cron_scheduler;
use crate::follow_up;
use crate::log;
use crate::login_item;
use crate::media_retention;
use crate::memory;
use crate::memory_organization;
use crate::migrate_1x;
use crate::notify;
use crate::shortcuts;
use crate::sidecar;
use crate::updater;

pub fn start(app: &tauri::App, is_dev: bool, hidden_start: bool) {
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

    // T-597：媒体文件老化清理。延迟几分钟在后台线程里跑一次，
    // 保留期读「设置 → 系统 → 日志」里那份 `mediaRetentionDays`（默认 30 天）。
    media_retention::spawn_startup_cleanup(state.data_dir.clone());

    // T-191：sidecar 空闲回收。槽里那个 Node 进程实测 60–100 MB，
    // 渠道不跑的时候没理由常驻 ——「懒启动」省下的内存不能因为
    // 一次失败的 `plugin:start` 就永久还回去。
    sidecar::install_idle_reclaimer(Arc::clone(&state.sidecar));

    // 需求 #14（本仓独有）：小时级后台巡检。
    //
    // 它要读 `state.data_dir` 里的设置（那个「启动时自动检查更新」开关），
    // 所以跟其它后台循环摆在一起 —— 放在 `AppState` 建好之前会读不到设置。
    // 函数内部只是 `spawn` + 先睡三分钟，立刻返回，不拖慢启动。
    updater::install_patrol(app.handle().clone(), state.data_dir.clone());

    // S-376：1.x → 2.0 升级的旧版清算。
    //
    // **必须等窗口建好再调**，理由同上面几个后台服务：这是一次可能要跑十几秒的
    // 外部进程（旧 NSIS 卸载器），放在窗口之前会把「双击图标到看见界面」的间隔
    // 拉长到用户以为启动失败。这里还只是 `spawn` 一个线程，本函数立刻返回。
    //
    // 只清旧版安装，绝不动数据目录 —— 数据在 `%USERPROFILE%\.wishful-claw`，
    // 与安装位置无关，所以「先装新版、再清旧版」对用户是零风险路径。
    migrate_1x::cleanup_if_needed(&state.data_dir, is_dev);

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
// exe 换路径（T-053 把 exe 改名为 wishful-claw.exe，老条目现在指向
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
// 窗口建出来是藏着的（`boot_window` 里 `.visible(false)`；T-640 之后正常启动由首帧门负责显示），用户双击图标后
// 屏幕上什么都没发生 —— 与「启动失败」在观感上无法区分。旧实现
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

}
