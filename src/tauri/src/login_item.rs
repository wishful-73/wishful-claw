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
pub fn reconcile(_app: &AppHandle, hide_window: bool) {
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
