//! 开机自启（`app:get-login-item-settings` / `app:set-login-item-settings`，T-070）。
//!
//! ## 这两条通道一直不在审计分母里
//!
//! 权威分母是 `MESSAGEPACK_INVOKE_CHANNELS`（357）+ `HOOK_IPC_CHANNELS` 展开（8）= **365 条**
//! （T-068 重算；早前这里写的 376 是按旧口径算的，已作废），但 `window.api.invoke(ch)`
//! 走的是 `toMessagePackChannel()`（`src/shared/messagepack/binary-ipc.ts:118`），
//! 它给**任意**通道拼 `:msgpack` 后直接发，不查任何表。所以只要渲染层自己写了
//! 通道名，就不需要先在表里登记。
//!
//! 结果就是：设置页「开机自启」开关（`RuntimePanel.tsx:33,48`）从 Tauri 壳落地
//! 第一天起就一直是坏的，而覆盖率报告显示「缺口里被真实调用 4 条」时根本没算上它。
//! 2026-11-06 给 `.wishful-claw/notes/ipc-gap-scan.mjs` 补了第 5 段才扫出来：
//! 分母外共 40 条，壳侧未处理 37 条 —— 其中落在**主窗口设置页**的只有这两条，
//! 其余 35 条全是还没做的辅助窗口（`launcher:*` / `file-search:*` / `clipboard:*`
//! 与 `main-window:*`），归 P2/P3，不在这里。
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
//! ## 为什么用 `tauri-plugin-autostart`
//!
//! Windows 上落地方式就是 `HKCU\...\CurrentVersion\Run` 一个值。自己用
//! `RegSetValueExW` 也能写（`windows` crate 已在依赖里），但那是一段没法单测的
//! unsafe，而插件已经把「写 / 删 / 查」三件事做完了。
//!
//! 代价：插件的命令行参数在 `init` 时定死，改不了。主仓 `applyLoginItem(openAtLogin,
//! hideWindow)` 会把 `--hidden` 写进注册表值（`main-window-config.ts:137`），本仓
//! **这一步没做**：`hideWindowOnLaunch` 存在 `main-window-config.json` 里，而读它的
//! `main-window:*` 整组通道还没迁（P3，T-073 那批），壳也没有 `--hidden` 启动语义。
//! ⇒ 现在开关只会把值写成**裸 exe 路径**，开机自启会正常弹窗。等 `main-window:*`
//! 迁过来时，这里必须一起换成能带参数的写入口 —— 注册表里存的是**一条写死的
//! 命令行**，不是对我们配置的引用，改配置不重写就等于没改。
//!
//! 注册表值名取 `productName`（`tauri.conf.json` = `Wishful Work`），与正式版
//! `WishfulClaw` 天然分开 —— T-053 的改名在这里顺带把两个仓的开机项隔离了。

use serde_json::{json, Value as JsonValue};
use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt;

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

/// 读当前 OS 状态。
pub fn get(app: &AppHandle) -> Result<JsonValue, String> {
    app.autolaunch()
        .is_enabled()
        .map(|on| json!(on))
        .map_err(|e| format!("读取开机自启状态失败：{e}"))
}

/// 写入并回读。
///
/// 单写入口：将来带上 `--hidden` 参数时，只改这一处。
pub fn set(app: &AppHandle, enabled: bool) -> Result<JsonValue, String> {
    let manager = app.autolaunch();
    let applied = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    if let Err(e) = applied {
        // 不回 Err：渲染端 `catch` 会自己把开关翻回去，但界面上没有任何错误可查。
        // 这里返回回读到的真实状态（通常仍是原值），让开关落到实际状态上，
        // 同时把原因写进日志。
        crate::log::log_from(
            "login-item",
            &format!("设置开机自启为 {enabled} 失败：{e}"),
        );
        return get(app);
    }
    get(app)
}

/// 启动时自愈（T-070 ③）。
///
/// 只有**已经开着**才重写：替用户创建一个他没要求的自启项是越界。
/// 重写的意义在于注册表那条是快照 —— exe 路径变了（T-053 改过名）或条目建于
/// 该功能之前，条目都会指向一个不存在的东西，用户开机什么也得不到，而开关
/// 照样显示「开」。
pub fn reconcile(app: &AppHandle) {
    let manager = app.autolaunch();
    match manager.is_enabled() {
        Ok(true) => {
            if let Err(e) = manager.enable() {
                crate::log::log_from("login-item", &format!("自启条目重写失败：{e}"));
            }
        }
        Ok(false) => {}
        Err(e) => crate::log::log_from("login-item", &format!("自启状态读取失败：{e}")),
    }
}

/// 分发。返回 `None` 表示不是自己管的通道。
pub fn handle(
    app: &tauri::AppHandle,
    channel: &str,
    args: &rmpv::Value,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "app:get-login-item-settings" => Some(get(app)),
        // 入参不是布尔时**不回 Err**。msgpack 线上 `Err` 会被编码成 `{ error }`
        // 值（`bridge_invoke` 的 `(MessagePack, Err)` 分支），而渲染端的 `invoke`
        // 只负责解包 payload —— 结果是 `undefined`，既不是抛异常也不是布尔。
        // `RuntimePanel` 拿 `undefined !== checked` 去比，开关会落到一个假值上。
        // 回读真实状态最稳：开关停在 OS 事实上，同时日志里留下是谁乱传的。
        "app:set-login-item-settings" => Some(match parse_bool_arg(args) {
            Some(enabled) => set(app, enabled),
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
}
