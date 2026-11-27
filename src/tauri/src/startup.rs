//! 启动环境准备（T-044 / T-051 / T-165）。
//!
//! 这一整段**必须**在 `tauri::Builder` 之前跑完，而且顺序有强依赖：
//!
//! ```text
//! is_dev          → 决定数据目录名与实例身份
//! 环境变量覆盖     → 必须在 resolve_data_dir **之前**（否则变量被绕过）
//! resolve_data_dir → 得到最终权威路径
//! 写回环境变量     → worker 继承的就是这个值
//! log::init        → 之后才有地方落痕
//! startup_trace    → 依赖 log
//! ```
//!
//! ## 为什么单独一个文件
//!
//! 这段的每一行都对应一次真实事故（T-044 的 dev 壳读正式库、T-165 的打包版
//! 打正式库导致 `TypeInitialization_Type_NoTypeAvailable`）。混在 `main()` 里
//! 时，改窗口代码的人不会注意到「顺序不能动」。

use std::path::PathBuf;

use crate::brand;
use crate::crash_guard;
use crate::data_dir::{
    home_dir, is_prod_library, resolve_data_dir, resolve_is_dev, DATA_DIR_NAME,
    DEV_DATA_DIR_NAME,
};
use crate::log;
use crate::startup_trace;

/// 启动期解析出来、后续到处要用的一组值。
pub struct Env {
    pub is_dev: bool,
    /// 项目目录名（`.wishful-claw` / `.wishful-claw-dev`），不是绝对路径。
    pub project_dir: &'static str,
    /// 全局数据目录的绝对路径（`~/.wishful-claw[-dev]`）。
    pub data_dir: PathBuf,
    /// `WISHFUL_CLAW_DEV_URL`：只在 dev 下由 vite 提供。
    pub dev_url: Option<String>,
}

pub fn prepare() -> Env {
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
//   壳自己用 ~/.wishful-claw（resolve_data_dir 的返回值）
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

// T-262：崩溃取证。位置**紧贴 `log::init` 之后**，理由有两层：
//
// 1. 崩溃目录要用 `data_dir`，所以不能更早；
// 2. 它必须在下面那句「启动」日志**之前** —— 那句日志本身就在拼一堆格式化字符串，
//    而 08:50 那次崩溃恰好落在 agent 跑完、大量对象刚释放的时刻。取证装晚了，
//    万一崩在启动阶段就是零现场。
//
// 装的是 panic hook + SEH filter 两套，理由见 `crash_guard` 模块头：
// `0xC0000374` 走 RaiseFailFastException，两套都接不住，但**其余类型**都能接住。
crash_guard::init(&data_dir);

// T-185：启动期打点。必须在 `log::init` 之后 —— 打点唯一的价值是落盘，
// 只在 stdout 上等于关掉终端就没了。装在这里能覆盖到「建窗口 / 连 worker /
// 首屏 IPC」全部阶段，而这三段正是崩溃窗口（+70~80s）所在。
startup_trace::install();

// 上一次运行如果是异常退出，日志里要有一句明确的提醒。
// 不靠人去 `crash/` 目录里翻 —— 那句话会出现在每次启动的头部。
if let Some(path) = crash_guard::last_crash_archive() {
    log::log_from(
        "crash",
        &format!(
            "⚠ 上次运行异常退出，崩溃现场: {}",
            path.file_name().unwrap_or_default().to_string_lossy()
        ),
    );
}

// 日志等级（T-381）：环境变量 > 设置页 > 构建默认。
//
// 之前这两行只是 `set_var` 一个**没人读**的变量，于是设置→系统→日志 里那个
// 下拉成了装饰品：存得下、界面上看得见，就是不影响写盘。
match log::init_level_from_env() {
    Some(level) => log::log_from(
        "main",
        &format!(
            "日志等级被 WISHFUL_CLAW_LOG_LEVEL 钉死：{:?}（本次运行内设置页的改动不生效）",
            level
        ),
    ),
    None => {
        // 构建默认：dev 全开（debug），打包版 info。
        //
        // 不用 Electron 那档 `error` 默认值：降到 error 会让启动、worker、崩溃提示
        // 这一整段直接消失，排查能力倒退（旧实现 S-247 吃过一次）。
        log::set_build_default_level(log::Level::Info);
        // dev 构建始终 debug（不采纳设置页）；打包版读设置，缺省 info。
        let applied = log::apply_level_for_build(&data_dir, is_dev);
        log::log_from(
            "main",
            &format!(
                "日志等级：{:?}（{}）",
                applied,
                if is_dev {
                    "dev 构建全开，设置页不参与"
                } else {
                    "读自设置或默认值"
                }
            ),
        );
    }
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

    Env {
        is_dev,
        project_dir,
        data_dir,
        dev_url,
    }
}
