//! 扩展 JS 运行时通道（T-297）：`extension-js:*`。
//!
//! 从 `channel/runtime.rs` 抽出来的（原文件在加完本块后越过 500 行门禁）。
//! 抽的边界就是「只有 T-297 引入的两条」：判通道 + 转发，一个不需要
//! sidecar 就能单测的谓词加一条纯转发，不牵动渠道运行时那些老函数。
//!
//! ## 为什么要正向通道
//!
//! 渲染层要主动列扩展工具（`mcp-capability-bridge` 拼能力清单、插件面板显示），
//! 所以必须有一条渲染层 → sidecar 的路，不能只靠 worker 的反向请求。
//!
//! ## 为什么用前缀而不是白名单
//!
//! sidecar 方法表里加第 4 条（比如将来的 `extension-js/install-from-npm`）时，
//! 壳这侧**不用改**。判窄的症状是「工具莫名失败」，比报错好查。

use std::sync::Arc;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::mp_to_json;
use crate::worker::Worker;

/// `extension-js:*` —— 扩展 JS 远行时（T-297）。
///
/// 与 `plugin:*` 同一规则：通道名冒号换斜杠（`extension-js/list-tools`），
/// sidecar 方法表一律用斜杠。
///
/// ## 两种写法都认（T-389）
///
/// 渲染层把这两条域内的通道写成了两种形态：安装那三条用冒号
/// （`extension-js:install-from-spec`），而 T-391 的浏览器半加载用斜杠
/// （`client-plugin-boot.ts:51` 的 `extension-js/client-bundle`）。
/// 只判冒号时斜杠形态会落到兜底，被猜成同名方法发给 worker ——
/// worker 零注册，报「壳侧没有实现」，而 sidecar 里其实早就登记了。
/// 症状就是启动即刷三条 `兜底猜错 extension-js/client-bundle`。
///
/// 判宽不是偷懒：这条域的下游本来就把冒号换成斜杠，两种写法在
/// [`runtime_extension_js_tool`] 里会归一到同一个方法名。
pub(crate) fn is_extension_js_channel(channel: &str) -> bool {
    channel.starts_with("extension-js:") || channel.starts_with("extension-js/")
}

/// 转发 `extension-js:*` 给 sidecar。
///
/// 参数原样透传，不重排 —— 三条 handler 读的都是顶层字段
/// （`extensionId` / `toolName` / `arguments`），壳多包一层反而会让它们全变 undefined。
///
/// 失败回 `{ error }` 而不是 `Err`：调用方（bridge 与面板）拿到的应该是
/// 「这个扩展出问题了」，不是「壳坏了」。`Err` 只留给帧层故障。
pub(crate) async fn runtime_extension_js_tool(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    channel: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        Err(error) => return Ok(json!({ "error": format!("扩展运行时进程起不来：{error}") })),
    };

    let method = channel.replace(':', "/");
    match live.invoke(&method, args.clone()).await {
        Ok(result) => Ok(mp_to_json(&result)),
        Err(error) => Ok(json!({ "error": format!("{channel} 失败（sidecar）：{error}") })),
    }
}
