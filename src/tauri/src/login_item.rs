//! 开机自启（`app:get-login-item-settings` / `app:set-login-item-settings`，T-070）
//! 与 `--hidden` 启动语义（T-177）。
//!
//! ## 这两条通道一直不在审计分母里
//!
//! 权威分母是 `MESSAGEPACK_INVOKE_CHANNELS`（357）+ `HOOK_IPC_CHANNELS` 展开（8）= **365 条**
//! （T-068 重算），但 `window.api.invoke(ch)` 走的是 `toMessagePackChannel()`
//! （`src/shared/messagepack/binary-ipc.ts:118`），它给**任意**通道拼 `:msgpack` 后直接发，
//! 不查任何表。所以只要渲染层自己写了通道名，就不需要先在表里登记。
//!
//! 结果就是：设置页「开机自启」开关（`RuntimePanel.tsx:33,48`）从 Tauri 壳落地
//! 第一天起就一直是坏的，而覆盖率报告显示「缺口里被真实调用 4 条」时根本没算上它。
//!
//! ## 契约（照 `RuntimePanel.tsx`）
//!
//! | 通道 | 入参 | 返回 |
//! | --- | --- | --- |
//! | `app:get-login-item-settings` | 任意（忽略） | **裸布尔**，不是 `{enabled}` |
//! | `app:set-login-item-settings` | **裸布尔**，不是 `{enabled}` | 应用后**回读**的真实状态 |
//!
//! 返回裸布尔这条很关键：`RuntimePanel` 拿 `osEnabled` 直接 `setState`，写成对象
//! 会让开关永远显示为「开」。回读状态也是故意的 —— 开关必须镜像 OS，不是镜像
//! 请求值，写不进去时要能自己弹回去。
//!
//! ## 为什么不再用 `tauri-plugin-autostart`（T-177 换了）
//!
//! T-070 当初选插件正是为了避开一段没法单测的 unsafe，但插件的**命令行参数在
//! `init()` 时定死**，而 `--hidden` 必须能随配置开、随配置关（旧实现
//! `main-window-config.ts:137` 会把 `--hidden` 写进注册表值）。三条路里只有
//! 「自己写注册表」可行。
//!
//! 关键是把「命令行怎么拼」从 unsafe 里剥出来：`build_command_line` 是纯函数、
//! 有单测；真正碰注册表的是 `windows-registry` 的安全封装，不是裸
//! `RegSetValueExW`。
//!
//! **顺手修掉插件的一个 bug**：`auto-launch 0.6.0` 用
//! `format!("{} {}", app_path, args)` 拼值，**路径不加引号**。装到
//! `C:\Program Files\Some App\` 这类带空格的路径下（T-294 之后我们的默认目录
//! 不带空格了，但用户可以自己装到任何地方），Windows 解析命令行
//! 时会把 `C:\Program` 当 exe、`Files\Some` 当第一个参数 —— 开机什么都不启动。
//! 这里一律加引号。
//!
//! ## 写入只有一个入口
//!
//! `apply_login_item(open_at_login, hide_window)`。旧实现注释原文：
//!
//! > `args` 不是装饰：OS 只存一条命令行的字面量，所以 `HIDDEN_FLAG` 必须成为
//! > 它的一部分，开机才能安静启动。**每一个写入方**都要走这里，因为三个调用点
//! > 各自调 `setLoginItemSettings` 迟早会在参数上分歧。
//!
//! 本仓现在是两个写入方：`app:set-login-item-settings`（T-070）与
//! `main-window:update-config`（T-177），都走 `apply_login_item`。
//!
//! 注册表值名取 `productName`（`tauri.conf.json` = `WishfulClaw`，T-294 去掉了
//! 空格），与正式版 `WishfulClaw` 天然分开 —— T-053 的改名在这里顺带把两个仓的
//! 开机项隔离了。
//!
//! ⚠️ 值名从 `Wishful Claw` 改成 `WishfulClaw` 之前写过的项会成孤儿（不会自己
//! 消失，但也不再被读取）。本机实测改名前没写过，没有历史遗留。
//!
//! ## dev 壳一律不碰系统自启（T-640 §3.4，2026-12-13）
//!
//! dev 壳是 **debug 构建**：`main.rs:14` 只在 release 加 `windows_subsystem = "windows"`，
//! 所以 debug 进程自带 console —— 被开机自启拉起就多一个 cmd 黑窗；同时 `cfg(dev)`
//! 让它连 `devUrl`，开机时没有 vite server ⇒ 资源全 404 ⇒ 白屏。
//!
//! 而 `reconcile` 过去**不看 dev/prod**，只要 Run 项已存在就用 `current_exe()`
//! 重写 —— dev 壳跑一次，用户的开机启动就从安装版变成
//! `...\target\debug\wishful-claw.exe`。2026-12-11 本机「开机弹黑窗 + 白屏」
//! 两次现场就是这么来的。
//!
//! 现在的口径：**`set` 不写、`reconcile` 不重写**，只把历史上写脏的 debug 项
//! 清掉（[`platform::cleanup_debug_entry`]）；`get` 仍读真实值，让设置页的开关
//! 镜像 OS 事实，只是渲染层置灰不可操作。

use serde_json::{json, Value as JsonValue};
use tauri::AppHandle;

/// 静默启动开关。写入方与读取方共用同一个字面量，两边不会漂移。
///
/// 旧实现 `startup-flags.ts:18` 同值。
pub const HIDDEN_FLAG: &str = "--hidden";

/// `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`。
#[cfg(target_os = "windows")]
const RUN_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";

/// 任务管理器「启动」页的启用/禁用覆写。
///
/// 不处理它的后果：用户曾在任务管理器里禁用过这一项，之后我们把 Run 值写回去，
/// 开关显示「开」，开机却仍然不启动 —— 因为 Windows 要先看这里。
#[cfg(target_os = "windows")]
const APPROVED_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

/// 任务管理器「已启用」状态的字节串（12 字节，前 4 字节 0x02 = 允许）。
///
/// 与 `auto-launch 0.6.0` 的 `TASK_MANAGER_OVERRIDE_ENABLED_VALUE` 逐字节相同。
#[cfg(target_os = "windows")]
const APPROVED_ENABLED: [u8; 12] = [
    0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
];

/// 拼注册表里的命令行。
///
/// **一律加引号**：`C:\Program Files\...` 这种路径不加引号会被 Windows 按空格
/// 切开，开机启动的是一个不存在的 `C:\Program`。加引号对无空格路径同样正确。
///
/// `hide_window` 为真时把 [`HIDDEN_FLAG`] 附在后面，开机才安静进托盘。
pub fn build_command_line(exe_path: &str, hide_window: bool) -> String {
    if hide_window {
        format!("\"{exe_path}\" {HIDDEN_FLAG}")
    } else {
        format!("\"{exe_path}\"")
    }
}

/// 启动时该不该显示主窗口。
///
/// 旧实现 `startup-flags.ts` 特意说明：`argv` 里还混着 `--inspect`、
/// `--remote-debugging-port=…` 这类别人的开关，所以要的是**整参数精确匹配**，
/// 不是 `contains` —— 否则 `--hidden-not-really` 也会被当成静默启动。
pub fn should_show_on_startup<I, S>(argv: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    !argv.into_iter().any(|arg| arg.as_ref() == HIDDEN_FLAG)
}

/// 当前进程的 exe 绝对路径。
fn current_exe_string() -> Result<String, String> {
    std::env::current_exe()
        .map(|path| path.display().to_string())
        .map_err(|e| format!("取当前 exe 路径失败：{e}"))
}

/// 当前壳是不是 dev（T-640）。
///
/// `is_dev` 是 `startup::prepare` 算出来的，与 `main.rs:10-12` 的口径一致：
/// debug 构建 **或** 显式 `WISHFUL_CLAW_SHELL_DEV=1` 都算 dev。
/// 拿不到 AppState（极早期）时按生产处理 —— 宁可不动，也不要因为状态未就绪去写别人。
fn shell_is_dev(app: &AppHandle) -> bool {
    use tauri::Manager;

    app.try_state::<crate::bridge::AppState>()
        .map(|state| state.is_dev)
        .unwrap_or(false)
}

/// 命令行是否指向 cargo 的 debug 产物目录（T-640）。
///
/// 只有我们自己会把 debug 路径写进 Run 项（`reconcile` 用的是 `current_exe()`），
/// 用户手工填不会特意指向 `target\debug\`。Windows 路径大小写不敏感，
/// 统一转小写再比；反斜杠与正斜杠都认。
fn is_debug_build_command(command: &str) -> bool {
    let lowered = command.to_ascii_lowercase();
    lowered.contains(r"\target\debug\") || lowered.contains("/target/debug/")
}

/// 注册表值名 —— 与 `tauri.conf.json` 的 `productName` 一致。
fn value_name() -> &'static str {
    crate::brand::PRODUCT_NAME
}

// ─────────────────────────── Windows 实现 ───────────────────────────

#[cfg(target_os = "windows")]
mod platform {
    use super::*;

    /// 单一写入口：写 / 删自启项，并同步任务管理器的启用标记。
    ///
    /// 只写 `HKCU`：`HKLM` 需要管理员权限，而一个「设置 → 开机自启」的普通开关
    /// 弹 UAC 是错的。插件默认是 Dynamic（先试 HKLM，被拒再退 HKCU），
    /// 结果一样但多一次失败的系统调用。
    pub fn apply(open_at_login: bool, hide_window: bool) -> Result<(), String> {
        use windows_registry::{CURRENT_USER, Type};

        let key = CURRENT_USER
            .create(RUN_KEY)
            .map_err(|e| format!("打开注册表 Run 键失败：{e}"))?;

        if open_at_login {
            let exe = current_exe_string()?;
            let command = build_command_line(&exe, hide_window);
            key.set_string(value_name(), &command)
                .map_err(|e| format!("写入自启项失败：{e}"))?;

            // 任务管理器禁用过的项要先「解锁」，否则写回去也不会启动。
            // 这个键在干净系统上可能不存在 —— 打不开就当没有，不是错误。
            if let Ok(approved) = CURRENT_USER.options().write().open(APPROVED_KEY) {
                let _ = approved.set_bytes(
                    value_name(),
                    Type::Bytes,
                    &APPROVED_ENABLED,
                );
            }
        } else {
            // 已经不存在时删除会报「找不到」，那不是失败。
            let _ = key.remove_value(value_name());
        }
        Ok(())
    }

    /// 读 Run 里的命令行。`None` 表示没有这一项。
    pub fn current_command() -> Option<String> {
        use windows_registry::CURRENT_USER;

        let key = CURRENT_USER.open(RUN_KEY).ok()?;
        key.get_string(value_name()).ok()
    }

    /// 清掉指向 debug 构建的自启项（T-640 §3.4）。
    ///
    /// 只在 dev 壳启动时调：历史上 `reconcile` 不看 dev/prod，已把用户的
    /// 开机启动写成了 `target\debug\wishful-claw.exe`。那一项必须删掉 ——
    /// 留着就等下一次开机弹黑窗 + 白屏。
    ///
    /// 指向正式版的项一律不碰：用户可能在 dev 壳里也开了自启开关，
    /// 那是安装版自己的事。
    pub fn cleanup_debug_entry() {
        use windows_registry::CURRENT_USER;

        let Some(command) = current_command() else {
            return;
        };
        if !is_debug_build_command(&command) {
            return;
        }
        let Ok(key) = CURRENT_USER.create(RUN_KEY) else {
            return;
        };
        let _ = key.remove_value(value_name());
        if let Ok(approved) = CURRENT_USER.options().write().open(APPROVED_KEY) {
            let _ = approved.remove_value(value_name());
        }
        crate::log::log_from(
            "login-item",
            &format!("已清掉指向 debug 构建的开机自启项：{command}"),
        );
    }
}

// ─────────────────────────── 非 Windows 占位 ───────────────────────────

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::*;

    pub fn apply(_open_at_login: bool, _hide_window: bool) -> Result<(), String> {
        Err("开机自启当前只在 Windows 上实现".into())
    }

    pub fn current_command() -> Option<String> {
        None
    }

    /// 非 Windows 没有 Run 项可清。
    pub fn cleanup_debug_entry() {}
}

/// 读当前 OS 状态。
///
/// 判据是「注册表里有没有这一项」，**不看命令行内容** —— 用户在任务管理器里禁用
/// 自启项时 Run 值仍然在，那是 Windows 自己的一种状态，不该让我们的开关跟着抖。
pub fn get(_app: &AppHandle) -> Result<JsonValue, String> {
    Ok(json!(platform::current_command().is_some()))
}

/// 写入并回读。
///
/// `hide_window` 由调用方给（T-177）：`app:set-login-item-settings` 只关心开关，
/// 传当前配置里的 `hideWindowOnLaunch`；`main-window:update-config` 传新值。
pub fn set(app: &AppHandle, enabled: bool, hide_window: bool) -> Result<JsonValue, String> {
    // T-640 §3.4：dev 壳不写系统自启。debug 构建带 console（黑窗）+ 连 devUrl
    // （白屏），写进去就是把用户的开机启动换成开发版。仍然回读真实值，
    // 让渲染层的开关镜像 OS 事实而不是请求值。
    if shell_is_dev(app) {
        crate::log::log_from(
            "login-item",
            &format!("开发版不写开机自启：忽略 set(enabled={enabled}, hide_window={hide_window})"),
        );
        return get(app);
    }
    if let Err(error) = platform::apply(enabled, hide_window) {
        // 不回 Err：渲染端 `catch` 会自己把开关翻回去，但界面上没有任何错误可查。
        // 这里返回回读到的真实状态（通常仍是原值），让开关落到实际状态上，
        // 同时把原因写进日志。
        crate::log::log_from(
            "login-item",
            &format!("设置开机自启为 {enabled}（隐藏启动={hide_window}）失败：{error}"),
        );
    }
    get(app)
}

/// 启动时自愈。
///
/// 只有**已经开着**才重写：替用户创建一个他没要求的自启项是越界。
/// 重写的意义在于注册表那条是**快照** —— exe 路径变了（T-053 改过名）、
/// 条目建于 `--hidden` 之前（连参数都没有）、或用户刚把 `hideWindowOnLaunch`
/// 改过，都只能靠重写纠正，否则用户开机会得到「什么都没启动」而开关显示为开。
pub fn reconcile(app: &AppHandle, hide_window: bool) {
    // T-640 §3.4：dev 壳不重写自启项。它只能写成 debug 路径，而下一次开机会
    // 拉起 debug 壳（黑窗 + 白屏）。改为清理历史上已写脏的那一条。
    if shell_is_dev(app) {
        platform::cleanup_debug_entry();
        return;
    }
    if platform::current_command().is_none() {
        return;
    }
    if let Err(error) = platform::apply(true, hide_window) {
        crate::log::log_from("login-item", &format!("自启条目重写失败：{error}"));
    }
}

/// 从入参里取布尔。
///
/// 正常路径是 msgpack 裸 `true/false`。整数 `1/0` 与 `{value|enabled|openAtLogin}`
/// 一并认：`binary-ipc` 对不同调用形态的编码不完全一致，宁可宽松解析，也别
/// 因为线格式细节把一个能用的开关打成报错。
fn parse_bool_arg(args: &rmpv::Value) -> Option<bool> {
    match args {
        rmpv::Value::Boolean(b) => Some(*b),
        rmpv::Value::Integer(i) => i.as_i64().map(|v| v != 0),
        rmpv::Value::Map(entries) => entries.iter().find_map(|(k, v)| {
            let key = k.as_str()?;
            if !matches!(key, "value" | "enabled" | "openAtLogin") {
                return None;
            }
            match v {
                rmpv::Value::Boolean(b) => Some(*b),
                rmpv::Value::Integer(i) => i.as_i64().map(|n| n != 0),
                _ => None,
            }
        }),
        _ => None,
    }
}

/// 分发。返回 `None` 表示不是自己管的通道。
///
/// `hide_window` 是当前 `hideWindowOnLaunch` 的取值 —— 由调用方从
/// `main_window_config` 读，这样本模块不必反向依赖那份配置。
pub fn handle(
    app: &tauri::AppHandle,
    channel: &str,
    args: &rmpv::Value,
    hide_window: bool,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "app:get-login-item-settings" => Some(get(app)),
        // 入参不是布尔时**不回 Err**。msgpack 线上 `Err` 会被编码成 `{ error }`
        // 值（`bridge_invoke` 的 `(MessagePack, Err)` 分支），而渲染端的 `invoke`
        // 只负责解包 payload —— 结果是 `undefined`，既不是抛异常也不是布尔。
        // `RuntimePanel` 拿 `undefined !== checked` 去比，开关会落到一个假值上。
        // 回读真实状态最稳：开关停在 OS 事实上，同时日志里留下是谁乱传的。
        "app:set-login-item-settings" => Some(match parse_bool_arg(args) {
            Some(enabled) => set(app, enabled, hide_window),
            None => {
                crate::log::log_from(
                    "login-item",
                    "app:set-login-item-settings 收到非布尔入参，已忽略并回读当前状态",
                );
                get(app)
            }
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rmpv::Value as Mp;

    #[test]
    fn parse_bool_accepts_wire_shapes() {
        assert_eq!(parse_bool_arg(&Mp::Boolean(true)), Some(true));
        assert_eq!(parse_bool_arg(&Mp::Boolean(false)), Some(false));
        assert_eq!(parse_bool_arg(&Mp::from(1)), Some(true));
        assert_eq!(parse_bool_arg(&Mp::from(0)), Some(false));
        assert_eq!(parse_bool_arg(&Mp::Nil), None);
        assert_eq!(parse_bool_arg(&Mp::from("true")), None);
    }

    #[test]
    fn parse_bool_reads_wrapped_object() {
        let wrapped = Mp::Map(vec![(Mp::from("enabled"), Mp::Boolean(true))]);
        assert_eq!(parse_bool_arg(&wrapped), Some(true));
        // 不认识的关键字不能被误读成 true/false
        let other = Mp::Map(vec![(Mp::from("other"), Mp::Boolean(true))]);
        assert_eq!(parse_bool_arg(&other), None);
    }

    /// 命令行必须加引号 —— 插件不加引号，装到 `C:\Program Files\` 下会开机不启动。
    #[test]
    fn command_line_quotes_path_with_spaces() {
        let line = build_command_line(r"C:\Program Files\Wishful Claw\wishful-claw.exe", false);
        assert_eq!(line, r#""C:\Program Files\Wishful Claw\wishful-claw.exe""#);
    }

    /// 无空格路径同样加引号（对 Windows 解析无害，且与 Electron 行为一致）。
    #[test]
    fn command_line_quotes_path_without_spaces() {
        let line = build_command_line(r"D:\claw\wishful-claw\wishful-claw.exe", false);
        assert_eq!(line, r#""D:\claw\wishful-claw\wishful-claw.exe""#);
    }

    /// `--hidden` 必须在引号**外面**，否则会被当成路径的一部分。
    #[test]
    fn hidden_flag_sits_outside_quotes() {
        let line = build_command_line(r"C:\Program Files\Wishful Claw\wishful-claw.exe", true);
        assert_eq!(line, r#""C:\Program Files\Wishful Claw\wishful-claw.exe" --hidden"#);
        assert!(!line.contains(r#"--hidden""#), "参数不能落在引号内");
    }

    /// 关掉隐藏启动后不能带残留空格 / 参数。
    #[test]
    fn hidden_flag_absent_when_disabled() {
        let line = build_command_line(r"C:\app\a.exe", false);
        assert!(!line.contains(HIDDEN_FLAG));
        assert!(!line.ends_with(' '), "不能留残留空格");
    }

    /// T-640：只有 `target\debug\` 算脏值，正式安装版与 `target\release\` 都不能误伤。
    #[test]
    fn debug_build_command_is_recognized() {
        assert!(is_debug_build_command(
            r#""D:\claw\wishful-claw\src\tauri\target\debug\wishful-claw.exe" --hidden"#
        ));
        assert!(is_debug_build_command(
            r#""D:/claw/wishful-claw/src/tauri/target/debug/wishful-claw.exe""#
        ));
        assert!(!is_debug_build_command(
            r#""D:\tools\WishfulClaw\wishful-claw.exe" --hidden"#
        ));
        assert!(!is_debug_build_command(
            r#""D:\claw\wishful-claw\src\tauri\target\release\wishful-claw.exe""#
        ));
    }

    /// 整参数精确匹配：`--hidden-not-really` 不算静默启动。
    #[test]
    fn startup_flag_needs_exact_match() {
        assert!(should_show_on_startup(["app.exe", "--hidden-not-really"]));
        assert!(should_show_on_startup(["app.exe", "--hiddenx"]));
        assert!(should_show_on_startup(["app.exe"]));
        assert!(!should_show_on_startup(["app.exe", "--hidden"]));
    }

    /// 混在别人的开关里也要认出来。
    #[test]
    fn startup_flag_found_among_other_switches() {
        let argv = [
            "app.exe",
            "--remote-debugging-port=9334",
            "--hidden",
            "--some-flag",
        ];
        assert!(!should_show_on_startup(argv));
    }
}
