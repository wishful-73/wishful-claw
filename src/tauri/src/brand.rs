//! 品牌与进程标识的**唯一真源**。
//!
//! 为什么要有这个文件：改名前 `"心相智能助手"`（窗口标题）和 `"WishfulClaw"`
//! （productName）各写各的，Windows 任务管理器里显示的是第三个东西——WebView2 那组
//! 子进程，因为它们由 `msedgewebview2.exe` 宿主，`Get-Process` 拿到的是宿主进程名。
//!
//! 三个概念必须分清，混在一起就会得出「壳叫 WebView2 管理器」的错误结论：
//!
//! | 概念 | 由谁决定 | 在哪看 |
//! |---|---|---|
//! | **窗口标题** | 本文件 `WINDOW_TITLE` → `WebviewWindowBuilder::title()` | Alt-Tab、任务栏、任务管理器「应用」组 |
//! | **进程名** | 可执行文件名（`Cargo.toml` 的 `[[bin]]` / `[package].name`） | 任务管理器「详细信息」的「名称」列 |
//! | **WebView2 子进程** | `msedgewebview2.exe --webview-exe-name=<宿主 exe 名>` | 详细信息里那一堆 `msedgewebview2.exe` |
//!
//! 第三项改不了——那是 Edge WebView2 运行时的宿主进程，任何用 WebView2 的应用
//! （含 Electron、Windows 搜索框、微信输入法）都一样。能改的是前两项 + 让任务管理器
//! 「应用」组显示我们的名字（见 `set_app_user_model_id`）。

/// 窗口标题（T-053，2026-11-05）。
///
/// ⚠️ 本仓**有意**不与旧实现 Electron 版对齐：这是实验仓，产品名带 `Work`
/// 就是为了在任务栏 / Alt-Tab / 任务管理器里一眼分清「哪个是正式版、
/// 哪个是实验壳」。同步旧实现代码时**不要**把这个文件改回去。
pub const WINDOW_TITLE: &str = "Wishful Claw";

/// 产品标识：exe 的 `FileDescription` / `ProductName`、安装包文件名、**安装目录名**、
/// 开机自启的注册表值名。
///
/// ⚠️ **绝不能带空格**（T-294，2026-11-12）。NSIS 的默认安装目录直接取它 ——
/// `currentUser` 落 `%LOCALAPPDATA%\<productName>`、`perMachine` 落
/// `%PROGRAMFILES%\<productName>`。带空格就是 `...\Wishful Claw\`，
/// 兄弟的原话：「安装目录我不希望有空格，这样让人很难接受。」
///
/// **要好看的名字用 [`WINDOW_TITLE`]**，两者故意分开：一个是文件系统的标识，
/// 一个是给人看的标题。
pub const PRODUCT_NAME: &str = "WishfulClaw";

/// 运行时显示名：按 dev/prod 区分，对齐 Electron 侧
/// `isPackaged ? WISHFUL_CLAW_DISPLAY_NAME : WISHFUL_CLAW_DEV_DISPLAY_NAME`。
///
/// 用于窗口标题与托盘 tooltip —— 兄弟指出的问题：托盘里看不出是不是开发版。
/// dev 与 prod 在托盘里混着时（正式版 + 实验壳同时跑），靠这个区分。
///
/// prod 分支返回 [`WINDOW_TITLE`] 而**不是** [`PRODUCT_NAME`]（T-294）：
/// 产品标识为了安装目录去掉了空格，给人看的地方不该跟着变丑。
///
/// 注意：窗口标题改了之后，前端 TitleBar 组件画的还是自己的文案（那是渲染层
/// 的事，`brand` 够不着）；这里管的是 OS 级标题（Alt-Tab / 任务栏 / 托盘悬停）。
pub fn display_name(is_dev: bool) -> &'static str {
    if is_dev {
        "Wishful Claw (开发版)"
    } else {
        WINDOW_TITLE
    }
}

/// 可执行文件名，同时是 WebView2 `--webview-exe-name` 的取值。
///
/// ⚠️ 改这里必须同步 `Cargo.toml` 的 `[package].name`（或加 `[[bin]] name`），
/// 否则 WebView2 报的宿主名与实际进程名不一致，`memory.rs` 的 `classify()` 会认错。
///
/// T-053：`wishful-claw-shell` → `wishful-claw`，与旧实现正式版进程名物理区分 ——
/// 两个实例同时跑时在任务管理器里不再是一对同名进程。
pub const EXE_NAME: &str = "wishful-claw";

/// worker 可执行文件名，与 `WishfulClaw.Worker.csproj` 的 `AssemblyName` 必须一致。
///
/// T-252：worker 原来叫 `WishfulClaw.Worker.exe`，跟**旧实现正式版的 worker 完全同名** ——
/// 两个实例同时跑时，任务管理器里两对 worker 进程分不清谁是谁（实测踩过：
/// 14424 是正式版 388 MB，19424 是 dev 61 MB，光看名字完全无法区分）。
///
/// ⚠️ **它天然以 `EXE_NAME` 开头**（`wishful-claw` + `-worker`）。而内存归因
/// `memory::tree::classify()` 是靠 `starts_with(EXE_NAME)` 认壳的 —— 判壳在前，
/// worker 那 60~390 MB 就会被算进「主进程」，内存面板和泄漏判据一起歪。
/// **所以 `classify()` 里 worker 分支必须排在壳前面。**
pub const WORKER_EXE_NAME: &str = "wishful-claw-worker";

/// Windows AppUserModelID。
///
/// 作用：任务管理器「应用」组、任务栏固定图标、Toast 通知都按 AUMID 归组。
/// 不设的话，Windows 会按 exe 路径推断，出现「同一个应用显示成两个」的情况。
///
/// 格式约定 `公司.产品[.子组件]`。
///
/// T-053：`com.wishfulclaw.desktop` → `com.wishfulclaw.desktop`。旧实现那条注释
/// 说「AUMID 一旦发布就不该再变」——那是针对**已发布的同一产品**；本仓是
/// 独立实验壳，AUMID 必须与正式版不同，否则两个实例在任务管理器「应用」组
/// 里归到一起，正是本次要避免的混淆。
pub const APP_USER_MODEL_ID: &str = "com.wishfulclaw.desktop";

/// 设置当前进程的 AppUserModelID。
///
/// 只影响 Windows；其它平台是空操作。失败不致命（只是归组不生效），所以返回 `bool`
/// 让调用方决定要不要记日志，而不是 panic。
#[cfg(target_os = "windows")]
pub fn set_app_user_model_id() -> bool {
    use std::os::windows::ffi::OsStrExt;

    // 直接声明 FFI，不为这一个函数拉 `windows-sys` 依赖：
    // 签名见 shell32!SetCurrentProcessExplicitAppUserModelID（Windows 7+）。
    #[link(name = "shell32")]
    extern "system" {
        fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
    }

    let wide: Vec<u16> = std::ffi::OsStr::new(APP_USER_MODEL_ID)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    // SAFETY: `wide` 以 NUL 结尾且在本调用期间存活，符合 API 对 LPCWSTR 的要求。
    let hr = unsafe { SetCurrentProcessExplicitAppUserModelID(wide.as_ptr()) };
    hr >= 0
}

#[cfg(not(target_os = "windows"))]
pub fn set_app_user_model_id() -> bool {
    true
}

// ── T-059 → T-060：任务栏行为的正确解 ──────────────────────────────
//
// 【T-059 结论已废弃】最初判断「剥 MINIMIZEBOX/MAXIMIZEBOX 就能对齐 Electron」
// 是错的：剥掉位之后任务栏点击确实不再最小化，但也**什么都不发了** ——
// 正式版「活动窗口点任务栏 → 隐藏到托盘」反而实现不了。
//
// T-060 真相：正式版的隐藏行为不是系统默认，而是「拦截最小化转隐藏」惯用法
// （Electron 侧靠 `close→hide` + 托盘 toggle 组合）。Tauri 壳在 main.rs 里
// 子类化 WndProc 拦 `SC_MINIMIZE → SW_HIDE`，任务栏点击 / Win+Down /
// TitleBar 最小化按钮三条路全部转隐藏，窗口从不进入最小化态。
//
// 下面这组常量与函数保留：MAXIMIZEBOX 位在未来可能用于 Snap Layouts 调优，
// strip_minmax_box_bits 及其单测留作位运算参照，**当前无调用方**。

/// WS_MINIMIZEBOX：任务栏点击最小化 / 标题栏最小化按钮的前提。
#[allow(dead_code)]
pub const WS_MINIMIZEBOX: i64 = 0x0002_0000;
/// WS_MAXIMIZEBOX：依附于 caption 的最大化位。
#[allow(dead_code)]
pub const WS_MAXIMIZEBOX: i64 = 0x0001_0000;

/// 【已废弃，无调用方】T-059 方案遗留，见模块头注释。保留只为位运算单测参照。
#[allow(dead_code)]
pub fn strip_minmax_box_bits(style: i64) -> i64 {
    style & !WS_MINIMIZEBOX & !WS_MAXIMIZEBOX
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 标题与 Electron 版**有意不同**（T-053）：实验壳必须一眼可辨，防混。
    #[test]
    fn window_title_matches_electron() {
        assert_eq!(WINDOW_TITLE, "Wishful Claw");
    }

    /// AUMID 必须带点号（公司.产品），否则 Windows 归组行为不可预期。
    #[test]
    fn app_user_model_id_is_dotted() {
        assert!(APP_USER_MODEL_ID.contains('.'), "AUMID 需要 公司.产品 形式");
    }

    /// exe 名不能带 `.exe` 后缀——WebView2 会自己拼。
    #[test]
    fn exe_name_has_no_extension() {
        assert!(!EXE_NAME.ends_with(".exe"));
    }

    /// 运行时显示名必须区分 dev/prod（T-054 追加）：托盘悬停 / Alt-Tab 里
    /// 一眼认出开发版。dev 名必须含「开发版」三个字，prod 名与 WINDOW_TITLE 一致
    /// （T-294：不再用 PRODUCT_NAME，那个为了安装目录去掉了空格）。
    #[test]
    fn display_name_distinguishes_dev() {
        assert!(display_name(true).contains("开发版"));
        assert_eq!(display_name(false), WINDOW_TITLE);
    }

    /// T-294：产品标识不能带空格 —— NSIS 默认安装目录直接取它，
    /// 带空格就落到 `...\Wishful Claw\`，兄弟明确不接受。
    #[test]
    fn product_name_has_no_spaces() {
        assert!(
            !PRODUCT_NAME.contains(char::is_whitespace),
            "PRODUCT_NAME 不能含空白字符，否则安装目录里带空格"
        );
    }

    /// T-059 遗留（方案被 T-060 取代）：位运算本身仍须只碰两个 box 位。
    #[test]
    fn strip_minmax_box_bits_only_touches_box_bits() {
        // 实测本仓壳的 style：0x14CF0000，含 CAPTION|SYSMENU|MINIMIZEBOX|MAXIMIZEBOX 等
        let real = 0x14CF_0000i64;
        let stripped = strip_minmax_box_bits(real);
        assert_eq!(stripped & WS_MINIMIZEBOX, 0, "MINIMIZEBOX 应被剥掉");
        assert_eq!(stripped & WS_MAXIMIZEBOX, 0, "MAXIMIZEBOX 应被剥掉");
        assert_eq!(stripped & 0x00C0_0000, 0x00C0_0000, "CAPTION 必须保留（动画）");
        // 其余位不动
        assert_eq!(stripped & !WS_MINIMIZEBOX & !WS_MAXIMIZEBOX, real & !WS_MINIMIZEBOX & !WS_MAXIMIZEBOX);
        // 幂等
        assert_eq!(strip_minmax_box_bits(stripped), stripped);
    }

    /// `tauri.conf.json` 的 `productName` 决定 exe 版本资源里的 `FileDescription`
    /// 和安装包显示名。两边必须一致，否则任务管理器/安装向导里会出现两个不同的名字
    /// ——改 `productName` 忘了改这里，是这类不一致最常见的来源。
    #[test]
    fn product_name_matches_tauri_conf() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json 应可解析");
        assert_eq!(
            conf["productName"].as_str(),
            Some(PRODUCT_NAME),
            "tauri.conf.json 的 productName 与 brand::PRODUCT_NAME 不一致"
        );
    }
}
