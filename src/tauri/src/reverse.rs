// 500 行豁免（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 5 条）：有序分派链，分支顺序即契约。`handle_reverse_request` 是一条 if/else 判定链：先认领渲染层方法 → 再认领本地能力 → 兜底回执，
// 任何一条提前或后退都会改变「谁先接住这个请求」。拆到多个文件后，「哪个分支赢」就变成必须同时打开几个文件才能回答的问题。
// 与旧实现 `ToolDispatchRouter.cs` 的豁免（500-line exemption）同一类理由。
//! worker → 前端 的反向请求路由。
//!
//! ## 为什么需要这一层
//!
//! C# worker 里的工具执行器（浏览器 / 桌面 / 审批 / 计划确认 / 派活…）自己干不了活，
//! 它们把活「反向」推给壳，然后 `await` 一个回执 ——
//! 见 `AgentRuntimeReverseRequests.RequestAsync`：那句 `await` **只受 cancellation
//! 约束、没有超时**。壳收到事件却不回执，worker 就永远挂在那行上：界面停在「思考中」、
//! CPU 空闲、日志一行不打，看着像死了，其实在等一个永远不来的回执。
//!
//! ## 三路分派（与 Electron `ipc/native-agent-runtime.ts` 对齐）
//!
//! | 路 | 处理方 | Tauri 侧现状 |
//! | --- | --- | --- |
//! | 桌面控制（截图 / 点击 / 滚动 / 枚举） | 主进程原生能力 | 已接 T-037（`desktop` 模块） |
//! | 主进程 method（cron / mcp / ssh / terminal / plugin / image…） | 主进程模块 | 待补（P1） |
//! | **渲染端 method（本文件）** | 前端 `renderer-tool-bridge.ts` | **本文件负责** |
//!
//! ## 一次「渲染端反向请求」的完整链路
//!
//! ```text
//! worker   ──event agent/reverse-request {id, method, params}──▶  Rust
//! Rust     ──emit  sidecar:renderer-tool-request:msgpack（MessagePack 字节）──▶  前端
//! 前端     ──invoke sidecar:renderer-tool-response:msgpack {requestId, result|error}──▶  Rust
//! Rust     ──request agent/reverse-response {id, result|error}──▶  worker
//! ```
//!
//! 线上格式全部是 MessagePack：前端 `renderer-tool-bridge.ts` 拿到字节就
//! `decodeIpcMessagePack`，所以 emit 的 payload 必须是 `{ __mpBin }`，由
//! `api-shim.js` 的 `revive` 还原成 `Uint8Array`。
//!
//! `requestId` 是壳自己生成的字符串，worker 只认它原来那个 `id` —— 两者靠
//! [`ReversePending`] 这张表对上。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, Emitter, Manager};

use crate::bridge::{mp_to_json, AppState};
use crate::worker::{log_line, Worker};

/// 发给渲染端的事件名。前端订阅的就是这个（`renderer-tool-bridge.ts` 用同名常量）。
const RENDERER_TOOL_REQUEST_EVENT: &str = "sidecar:renderer-tool-request:msgpack";

/// 渲染端回执走的 channel 是 `sidecar:renderer-tool-response:msgpack`。
/// `bridge_invoke` 会剥掉 `:msgpack` 后缀，所以 `bridge.rs` 里匹配的是裸名
/// `sidecar:renderer-tool-response` —— 那张 match 表用的是字面量，改名字时两边一起改。

/// 等渲染端回执的上限。
///
/// 比 Electron 的 `SIDECAR_RENDERER_REQUEST_TIMEOUT_MS` 略宽：Tauri 这边中间多一跳
/// 事件 + 一次 command，且用户交互类（ask-user / 计划评审）本来就要人慢慢点。
/// 真超时了也要回执 —— 不回执 worker 就永久挂住，那是比「工具失败」严重得多的事故。
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(150);

/// 「等人点」类请求的上限。
///
/// T-603 §3.2：上限不是随便定的 —— Worker 那边等人就是 `ToolCallTimeout.HumanWaitLimit` = 300 s，
/// 渠道文本审批（`SHELL_APPROVAL_TIMEOUT_MS`）也是 300 s。壳这侧 150 s 就撤单，
/// 于是「人 150 秒后才回同意」100% 失败，而且用户看不到任何解释。
/// 330 s = 300 s 上限 + 30 s 余量，保证渲染端 300 s 给出的结论能先到。
const INTERACTION_TIMEOUT: Duration = Duration::from_secs(330);

/// 等人回复的 method。其余 method 不该等人，继续用 150 s。
///
/// 加新的「弹窗/卡片/渠道文本审批」类 method 时，这里和渲染端 handler 一起加。
const INTERACTION_METHODS: &[&str] = &[
    // 向用户提问（交互卡片，也在渠道里走文本）
    "ask-user/request",
    // 计划评审
    "plan/review-request",
    // 目标执行前的确认卡
    "goal/confirm-request",
    // 子 agent / 主循环工具审批（渠道会话走文本审批，等 300 s）
    "sub-agent:approve-tool",
    // 申请临时关闭沙箱（S-207）
    "sandbox/elevation-request",
];

/// 这个 method 该等多久。
fn response_timeout(method: &str) -> Duration {
    if INTERACTION_METHODS.contains(&method) {
        INTERACTION_TIMEOUT
    } else {
        RESPONSE_TIMEOUT
    }
}

/// 回执发给 worker 时的超时。照抄 Electron `sendReverseResponse` 的 30s。
const RESPONSE_SEND_TIMEOUT: Duration = Duration::from_secs(30);

/// 走渲染端的全部 method。
///
/// 必须与 `src/main/ipc/native-agent-runtime.ts` 的 `rendererMethods` 集合逐字对齐 ——
/// 漏一条，那条工具就会掉进「未知 method」分支，表现为「这个功能在 Tauri 版上永远失败」。
/// 加新工具时两边一起加。
const RENDERER_METHODS: &[&str] = &[
    // 浏览器工具：真正的 Navigate/Click/Type 由 `browser-native-ui.ts` 操作 webview
    "browser/tool-request",
    // 向用户提问（交互卡片）
    "ask-user/request",
    // 计划：实时同步 UI 状态 / 请用户评审计划
    "plan/ui-update",
    "plan/review-request",
    // 目标执行前的确认卡
    "goal/confirm-request",
    // 子 agent 工具审批
    "sub-agent:approve-tool",
    // MCP 能力代理（list / inspect）
    "mcp:capability-list",
    "mcp:capability-inspect",
    // 技能管理
    "skill-management:execute",
    // 全局 PM → 项目会话派活
    "project/send-session-message",
    // 全局 PM 对项目会话队列的观测与干预（S-188）
    "project/session-queue",
    "project/remove-session-queue-message",
    "project/clear-session-queue",
    "project/resume-session-queue",
    "project/stop-session-run",
    // 会话跟进项
    "session-follow-up/update",
    // 申请临时关闭沙箱（S-207）
    "sandbox/elevation-request",
    // C# 侧没有视频解码器，抽帧只能交给渲染端（S-145 §六）
    "vision/extract-video-frames",
];

pub fn is_renderer_method(method: &str) -> bool {
    RENDERER_METHODS.contains(&method)
}

/// 发出去了、还没等到回执的请求。
///
/// 键是壳生成的 `requestId`，值是「回执该发给哪个 worker 的哪个 id」。
#[derive(Default)]
pub struct ReversePending {
    entries: Mutex<HashMap<String, Entry>>,
}

pub(crate) struct Entry {
    worker: Arc<Worker>,
    /// worker 原来那个 `id`（可能是整数也可能是字符串），回执要原样带回。
    worker_id: MpValue,
    method: String,
}

impl ReversePending {
    pub fn new() -> Self {
        Self::default()
    }

    /// 登一个待回执请求，返回壳这一侧的 `requestId`。
    fn insert(&self, worker: Arc<Worker>, worker_id: MpValue, method: String) -> String {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let request_id = format!(
            "tauri-renderer-tool-{nanos:x}-{:x}",
            SEQ.fetch_add(1, Ordering::Relaxed)
        );
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert(
                request_id.clone(),
                Entry {
                    worker,
                    worker_id,
                    method,
                },
            );
        }
        request_id
    }

    pub fn take(&self, request_id: &str) -> Option<Entry> {
        self.entries.lock().ok()?.remove(request_id)
    }
}

/// 处理 worker 推上来的 `agent/reverse-request`。
///
/// 三路里只有「渲染端」这一路通了，其余两类明确回错误 —— 回错误远好过不回：
/// 前者让 agent 拿到失败结果继续跑，后者让整轮静默挂死。
pub fn handle_reverse_request(
    app: &AppHandle,
    worker_slot: &Arc<OnceLock<Arc<Worker>>>,
    frame: &MpValue,
) {
    let Some(fields) = frame.as_map() else {
        log_line("反向请求不是 map，丢弃");
        return;
    };
    let params = fields
        .iter()
        .find(|(k, _)| k.as_str() == Some("params"))
        .map(|(_, v)| v.clone())
        .unwrap_or(MpValue::Nil);

    let Some(inner) = params.as_map() else {
        log_line("反向请求缺 params，丢弃");
        return;
    };

    // worker 的 id 可能是整数也可能是字符串，原样留着回执用
    let Some(worker_id) = inner
        .iter()
        .find(|(k, _)| k.as_str() == Some("id"))
        .map(|(_, v)| v.clone())
    else {
        log_line("反向请求没有 id，丢弃");
        return;
    };

    let method = inner
        .iter()
        .find(|(k, _)| k.as_str() == Some("method"))
        .and_then(|(_, v)| v.as_str())
        .unwrap_or_default()
        .to_string();

    let request_params = inner
        .iter()
        .find(|(k, _)| k.as_str() == Some("params"))
        .map(|(_, v)| v.clone())
        .unwrap_or(MpValue::Nil);

    // 参数可能很大（截图之类），只留前 400 字 —— 够看清是哪一种请求就行。
    let brief: String = mp_to_json(&request_params)
        .to_string()
        .chars()
        .take(400)
        .collect();
    log_line(&format!("反向请求 method={method} {brief}"));

    // ── 渲染端这一路 ──
    if is_renderer_method(&method) {
        route_to_renderer(app, worker_slot, worker_id, &method, request_params);
        return;
    }

    // ── 主进程 method：目前只接了通知这一条 ──
    //
    // `notify:desktop` 在 Electron 侧是走 `native-agent-runtime.ts:204` 的**内联**
    // 分支（不进 `dispatchReverseRequest`），所以这里也单列，不塞进大表。
    // 与渲染端正向调用的 `notification:show` 共用 `crate::notify`，两个入口行为一致。
    if method == "notify:desktop" {
        let result = crate::notify::show_from_json(app, &mp_to_json(&request_params));
        respond_result(worker_slot, worker_id, result);
        return;
    }

    // ── 桌面控制：截图 / 输入（T-037）──
    //
    // 这些活会**阻塞**：截一张 4K 图 + PNG 编码要几百毫秒，`delayMs` 还可能再等 5 秒。
    // 反向请求的 sink 跑在 worker 的事件线程上，就地做完会把后续事件全堵住 ——
    // 所以丢到阻塞线程池，做完再回执。
    if crate::desktop::is_desktop_method(&method) {
        let app = app.clone();
        let slot = Arc::clone(worker_slot);
        let method_for_log = method.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let result = crate::desktop::handle_reverse(&app, &method_for_log, &request_params);
            let success = result
                .get("success")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            log_line(&format!(
                "桌面操作 {method_for_log} ⇒ success={success}{}",
                result
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|e| format!(" error={e}"))
                    .unwrap_or_default()
            ));
            respond_result(&slot, worker_id, result);
        });
        return;
    }

    // ── 渠道动作：agent 主动发消息 / 回复（反向版 `plugin:exec`，T-159）──
    //
    // 渲染层那条路（正向）走 `channel::handle`；这里是 **worker 里的 agent 工具**
    // 走的那条 —— `AgentRuntimePluginExecutor.cs:79` 带 `{ pluginId, action, toolName, params }`
    // 请壳转发，然后只判 `response.error` 有没有值。两边共用
    // `channel::runtime_exec` 一个实现，形状漂移无从发生。
    //
    // 少了这条的后果不是报错，而是「对面发了消息、agent 想好了、回复发不出去」：
    // worker 拿到下面那句「Tauri 壳尚未实现该反向请求」，被 `EncodeError` 包成
    // 工具失败，agent 只会以为这个工具本身坏了，不会想到是壳没接。
    if method == "plugin:exec" || crate::channel::is_channel_tool(&method) {
        let Some(state) = app.try_state::<AppState>() else {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        };
        let Some(worker) = worker_slot.get().cloned() else {
            respond_error(worker_slot, worker_id, "worker 句柄未就绪");
            return;
        };
        let slot = Arc::clone(worker_slot);
        let sidecar = Arc::clone(&state.sidecar);
        let args = request_params.clone();
        // `method` 是借来的 `&str`，搬进 spawn 需要自有值。
        let channel = method.to_string();
        tauri::async_runtime::spawn(async move {
            // 两条路都在 `channel.rs`，形状由那边的注释守着：
            // - `plugin:exec` 按 action 分派（`executePluginAction`）
            // - 其余 14 条按 channel 名分派（`executeChannelSpecificPluginTool`）
            let outcome = if channel == "plugin:exec" {
                crate::channel::runtime_exec(&sidecar, &worker, &args).await
            } else {
                crate::channel::runtime_channel_tool(&sidecar, &worker, &channel, &args).await
            };
            match outcome {
                Ok(result) => respond_result(&slot, worker_id, result),
                // `runtime_exec` / `runtime_channel_tool` 的业务失败都自己回
                // `{ error }` 了，这里的 `Err` 只可能是意外路径。仍然接住 ——
                // 丢一个不回执会让 worker 那句 await 变成无期徒刑。
                Err(error) => respond_error(&slot, worker_id, &error),
            }
        });
        return;
    }

    // ── MCP 运行时（反向 `mcp:call-tool` / `mcp:read-resource`，T-178）──
    //
    // `AgentRuntimeMcpExecutor.cs:47-50` 在 agent 调到 `mcp__<server>__<tool>` 时，
    // 发 `mcp:call-tool`（或 `mcp:read-resource`）让壳去执行。**worker 自己不连
    // MCP server** —— 所以这条不通，agent 的每一个 MCP 工具调用都会失败。
    //
    // 参数是**扁平**的 `{ serverId, toolName, args }` / `{ serverId, resourceName }`，
    // 没有 `input` 包装（`CreateCallToolRequest` 直接写在根上），所以**不剥 input**，
    // 整份透传给 sidecar。这与 `cron:*` 那条刚好相反，别照抄。
    if method.starts_with("mcp:") {
        let Some(state) = app.try_state::<AppState>() else {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        };
        let sidecar = Arc::clone(&state.sidecar);
        let worker = Arc::clone(&state.worker);
        let slot = Arc::clone(worker_slot);
        let channel = method.clone();
        let args = request_params.clone();
        tauri::async_runtime::spawn(async move {
            let live = match sidecar.ensure(worker).await {
                Ok(live) => live,
                Err(error) => {
                    respond_error(&slot, worker_id, &format!("MCP 运行时进程起不来：{error}"));
                    return;
                }
            };
            // 冒号换斜杠，与 `plugin:*` / `mcp.rs::forward_runtime` 同一规则。
            let target = channel.replace(':', "/");
            match live.invoke(&target, args).await {
                Ok(value) => respond_result(&slot, worker_id, crate::bridge::mp_to_json(&value)),
                // 业务失败（server 没连、工具报错）在 sidecar 里已经包成
                // `{ success: false, error }`，走的是上面那条成功回执 ——
                // 这里的 `Err` 只可能是帧层故障。
                Err(error) => respond_error(&slot, worker_id, &error),
            }
        });
        return;
    }

    // ── 终端（反向 `terminal:*`，T-182）──
    //
    // worker 的 `AgentRuntimeTerminalExecutor.cs` 在 agent 用 `Terminal` 工具时
    // 发的是 `terminal:start` / `terminal:read` / `terminal:stop` —— **不是**
    // 渲染层那六条（`create` / `input` / `resize` / `kill` / `get` / `list`）。
    //
    // ## 参数不剥 `input`
    //
    // 旧实现 `reverse-handlers/index.ts:69-71` 是 `(p) => handleTerminalStart(p)` ——
    // 整份透传，`terminal-reverse-handler.ts` 自己读顶层 `command` / `cwd` /
    // `sessionId`。所以这里**不能**套 `unwrap_tool_input`：套了反而把
    // `sessionId` 这类外层字段弄丢，`handleTerminalStart` 会以
    // 「sessionId is required」失败，看着像 agent 没传参。
    //
    // ## 为什么和正向共用一张 sidecar 表
    //
    // 三条反向通道和正向六条**没有一个同名**，合并进同一张表后壳侧只需要
    // 一条 `terminal:` 前缀规则。语义上也该合并：agent 起的终端和用户开的终端
    // 是**同一批** node-pty 会话，否则 dock 里看不到 agent 开的那一个 tab。
    //
    // ## 刀 2c：三条反向也按开关分流
    //
    // 正向六条在 `terminal.rs` 按 `WISHFUL_TERMINAL_BACKEND` 分流，这里**必须读同一个判定**。
    // 分叉的后果不是报错而是「看不见」：dock 的 tab 只列它那一批会话，
    // agent 起的终端落在另一批里，用户永远见不到那条正在跑的命令。
    // 所以这里先问 `terminal::backend()`，再决定发给谁。
    // ── 终端查询（反向 `terminal:list` / `terminal:get`，T-569）──
    //
    // agent 的 `Terminal` 工具补了 `list` / `get` 两个只读动作，但这两条**和上面三条不一样**：
    // 它们与渲染层正向的六条**同名**（`terminal/list` / `terminal/get` 在 `terminal.rs`
    // 的 `handle` 里本来就实现了）。
    //
    // ## 为什么不把它们塞进上面那个分支
    //
    // 上面那三条走 `call_worker_public` 直连，**不过 `adapt`** —— 因为 start/read/stop
    // 的响应形状本来就是 worker 自己的（TS 那边同名 handler 是反向专用）。
    // 而 `list` / `get` 的消费者**跨后端**：worker 回 `{sessions}` / `{session, error}`，
    // sidecar（TS）回的是渲染层口径，`terminal.rs::adapt` 干的就是把这个差异拌平。
    // 直连 worker 就会让 agent 在切后端时拿到两种形状 —— 同一个工具两种解读，必然出二次 bug。
    //
    // 所以这两条直接交给 `terminal::handle`：它自己读完设置选后端，再统一过 `adapt`。
    if method == "terminal:list" || method == "terminal:get" {
        // 不在外部先取 state：`AppState` 的守卫不能跨进 spawn（'static）。只在这里确认一下
        // 「壳已就绪」这个前提，真正要用的那份状态在闭包内取（`terminal::handle` 要 `&AppState`）。
        if app.try_state::<AppState>().is_none() {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        }
        let slot = Arc::clone(worker_slot);
        let channel = method.clone();
        let args = request_params.clone();
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let state = match app_handle.try_state::<AppState>() {
                Some(state) => state,
                None => {
                    respond_error(&slot, worker_id, "壳尚未就绪：AppState 未初始化");
                    return;
                }
            };
            match crate::terminal::handle(&state, &channel, &args).await {
                Some(Ok(value)) => respond_result(&slot, worker_id, value),
                Some(Err(error)) => respond_error(&slot, worker_id, &error),
                // `terminal::handle` 对 `terminal:` 前缀恒返回 Some，这里是防御分支。
                None => respond_error(&slot, worker_id, &format!("terminal 方法未实现：{channel}")),
            }
        });
        return;
    }

    // T-587（老大 2026-12-08 13:45 打回）：`terminal:show` 原先漏在这一组之外。
    //
    // 症状不是报错而是「静默失效」：worker 确实发了请求（`AgentRuntimeTerminalExecutor.cs:516`），
    // `terminal-runtime.ts:42` 也把 reverse 表挂好了，但壳这边没认领 ——
    // 落到文件末尾那句「Tauri 壳尚未实现该反向请求：terminal:show」。
    // agent 只能当成工具坏了；用户说「我想看看」而面板永远不抬头。
    //
    // 归这一组的依据是**参数形状与实现位置都相同**，不是「名字都是 terminal」：
    //   • 摊平参数（`terminalId` / `sessionId` 写在顶层，见 executor `:504-510`），
    //     而 `list` / `get` 那组走 `unwrap_tool_input`，形状不同，不能混；
    //   • 真正实现在 sidecar 的 `terminal-reverse-handler.ts:206 handleTerminalShow`，
    //     不是 worker（`list` / `get` 那条要过 `terminal::handle` + `adapt`）。
    // 所以它就该跟 start / read / stop 走同一条「冒号换斜杠、交给 sidecar」的路。
    //
    // 它不碰进程（只广播 `terminal:show` 事件），但**仍需要 sidecar 在跑** ——
    // 广播由 TS 侧的 `safeSendMessagePackToAllWindows` 发出，壳自己不发。
    // 它也不跟 `terminal:start` / `read` / `stop` 走同一道**后端分流**：
    // 显示面板是纯 UI 广播（TS 侧 `safeSendMessagePackToAllWindows('terminal:show')`），
    // 不碰进程、不读写 pty 会话。
    //
    // 而终端后端的**默认值是 Worker**（`terminal.rs:85`），worker 注册表里没有
    // `terminal/show`（`TerminalModule.cs:45-60` 只有 create/input/resize/kill/get/read/list
    // + start/stop）。若跟着分流走，默认配置下就是「壳回了成功、面板不抬头」——
    // 比没接还难查：光看回执它是对的。
    //
    // 更根本的是，worker 根本发不出窗口事件。给它补一个 `terminal/show` 空实现
    // 只会把静默失效藏得更深（回执正常、什么也没发生）。所以这里显式绕开分流。
    if method == "terminal:start"
        || method == "terminal:read"
        || method == "terminal:stop"
        || method == "terminal:show"
    {
        let Some(state) = app.try_state::<AppState>() else {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        };
        let sidecar = Arc::clone(&state.sidecar);
        let worker = Arc::clone(&state.worker);
        let worker_handle = Arc::clone(&state.worker);
        // 刀 4：后端选择现在还要读设置文件，所以把 data_dir 一起带进 spawn。
        let data_dir = state.data_dir.clone();
        let slot = Arc::clone(worker_slot);
        let channel = method.clone();
        let args = request_params.clone();
        tauri::async_runtime::spawn(async move {
            // 冒号换斜杠，与 `plugin:*` / `mcp:*` 同一规则。
            let target = channel.replace(':', "/");

            // T-587：`terminal:show` 不参与后端分流（理由见本分支开头）。
            // 它是唯一一条「只广播、不碰进程」的终端反向请求。
            if method == "terminal:show" {
                let live = match sidecar.ensure(worker).await {
                    Ok(live) => live,
                    Err(error) => {
                        respond_error(&slot, worker_id, &format!("终端运行时进程起不来：{error}"));
                        return;
                    }
                };
                match live.invoke(&target, args).await {
                    Ok(value) => {
                        respond_result(&slot, worker_id, crate::bridge::mp_to_json(&value))
                    }
                    Err(error) => respond_error(&slot, worker_id, &error),
                }
                return;
            }

            if crate::terminal::backend(&data_dir) == crate::terminal::Backend::Worker {
                match crate::bridge::call_worker_public(&worker_handle, &target, args).await {
                    Ok(value) => {
                        respond_result(&slot, worker_id, crate::bridge::mp_to_json(&value))
                    }
                    // worker 侧的业务失败（`command is required`、`Terminal not found`）
                    // 是**成功回执里的 success:false**，走上面那条；这里的 `Err`
                    // 只可能是帧层故障（管道断了/超时）。
                    Err(error) => respond_error(&slot, worker_id, &error),
                }
                return;
            }

            let live = match sidecar.ensure(worker).await {
                Ok(live) => live,
                Err(error) => {
                    respond_error(&slot, worker_id, &format!("终端运行时进程起不来：{error}"));
                    return;
                }
            };
            match live.invoke(&target, args).await {
                Ok(value) => respond_result(&slot, worker_id, crate::bridge::mp_to_json(&value)),
                // `terminal-reverse-handler.ts` 的业务失败都回成
                // `{ success: false, error }`，走上面那条成功回执；
                // 这里的 `Err` 只可能是帧层故障。
                Err(error) => respond_error(&slot, worker_id, &error),
            }
        });
        return;
    }

    // ── 定时任务（反向 `cron:*`，T-161）──
    //
    // 这 4 条（`add` / `update` / `delete` / `list`）的实现**早就在 `cron.rs` 里了**，
    // 只是只有正向入口 `bridge.rs::handle` 调它 —— 反向一条都没路由。
    // 结果是 agent 的 `CronAdd` / `CronList` 工具拿到「Tauri 壳尚未实现该反向请求」。
    //
    // ## 为什么要先解 `input`
    //
    // worker 发的是 `{ toolName, input: {…真正的工具参数…}, parameters }`
    // （`AgentRuntimeCronExecutor.cs:55-65`），而 `cron::handle` 吃的是**扁平**参数。
    // 旧实现同一处也只做了一行解包（`cron-reverse-handler.ts:76`）：
    //
    // ```ts
    // const args = (raw.input as Record<string, unknown>) ?? raw
    // ```
    //
    // 注意是「**没有 `input` 就用原参数**」而不是「必须有 `input`」——
    // 正向调用（渲染层）本来就是扁平传的，同一个 `handle` 要两边都能吃。
    if method.starts_with("cron:") {
        let Some(worker) = worker_slot.get().cloned() else {
            respond_error(worker_slot, worker_id, "worker 句柄未就绪");
            return;
        };
        // T-192 之后 `cron::handle` 需要 `app`（发 `cron:fire`）和调度表
        // （`run-complete` 要确认 fireId）。两者都从 AppState 取 ——
        // 跟上面 `plugin:exec` 那条一样，壳没就绪就明确回错，不硬跑。
        let Some(state) = app.try_state::<AppState>() else {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        };
        let scheduler = Arc::clone(&state.cron);
        let app_handle = app.clone();
        let slot = Arc::clone(worker_slot);
        let args = unwrap_tool_input(&request_params);
        let channel = method.clone();
        tauri::async_runtime::spawn(async move {
            match crate::cron::handle(&app_handle, &worker, &scheduler, &channel, &args).await {
                Some(Ok(result)) => respond_result(&slot, worker_id, result),
                // `cron::handle` 的业务失败都自己回 `{ error }` 了，`Err` 是意外路径。
                // 仍然接住 —— 不回执会让 worker 那句 await 永久挂住。
                Some(Err(error)) => respond_error(&slot, worker_id, &error),
                // 不在 `cron.rs` 的 match 表里（比如将来新加的 `cron:xxx`）。
                None => respond_error(
                    &slot,
                    worker_id,
                    &format!("cron 方法尚未实现：{channel}"),
                ),
            }
        });
        return;
    }

    // ── 生图（反向 `image:generate`，T-162）──
    //
    // 走 HTTP，最长 120 s（生图确实慢），**不能**放阻塞线程池 —— 那是给
    // 截图/输入这种同步阻塞用的，网络等待放进去会白占一个线程。
    if method == "image:generate" {
        let Some(state) = app.try_state::<AppState>() else {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        };
        let slot = Arc::clone(worker_slot);
        // **不能**用 `unwrap_tool_input`：`image:generate` 的 payload 是
        // 「扁平字段 + 外加一个 `input`」（`AgentRuntimeImageGenerateExecutor.cs:71-98`），
        // `imageProviderId` / `imageModelId` / `count` / `quality` 全在**外层**。
        // 旧实现同一处也是直接把整个 params 交给 `handleImageGenerate`
        // （`reverse-handlers/index.ts:31`），读的就是外层 `params.prompt`。
        // 剥错了的症状：显式图片路由被静默忽略，用户选了模型却按别的出图。
        let args = merge_tool_input(&request_params);
        let data_dir = state.data_dir.clone();
        tauri::async_runtime::spawn(async move {
            let result = crate::image_generate::handle_reverse(&data_dir, &args).await;
            let success = result
                .get("success")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            log_line(&format!(
                "生图 ⇒ success={success}{}",
                result
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|e| format!(" error={e}"))
                    .unwrap_or_default()
            ));
            respond_result(&slot, worker_id, result);
        });
        return;
    }

    // ── SSH（反向 `ssh:exec` / `ssh:connection:list`，T-274-B）──
    //
    // `ssh.rs` 从 T-181 起就是**整域透传**（`ssh:` 前缀一律冒号换斜杠交给 sidecar），
    // 但只挂在**正向**入口 `bridge.rs::handle` 上，反向一条都没路由。
    //
    // 结果：agent 的 `SshExec` / `SshListConnections` 两个工具拿到上面那句
    // 「Tauri 壳尚未实现该反向请求」，而 sidecar 里 `ssh:exec`（`ssh-handlers.ts:121`）
    // 和 `ssh:connection:list`（`:80`）**早就注册好了** —— 这是纯路由缺口，不是没实现。
    //
    // 与 `mcp:` 那条同一形状：整份参数透传给 sidecar，冒号换斜杠。
    // **不剥 `input`**：worker 的 `AgentRuntimeSshToolExecutor.cs:205-215` 把
    // `connectionId` / `command` / `timeoutMs` / `execId` 全写在顶层，
    // 而 `ssh-handlers.ts:121` 读的也是顶层，套一层反而会全变 undefined。
    if method.starts_with("ssh:") {
        let Some(state) = app.try_state::<AppState>() else {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        };
        let sidecar = Arc::clone(&state.sidecar);
        let worker = Arc::clone(&state.worker);
        let slot = Arc::clone(worker_slot);
        let channel = method.clone();
        let args = request_params.clone();
        tauri::async_runtime::spawn(async move {
            let live = match sidecar.ensure(worker).await {
                Ok(live) => live,
                Err(error) => {
                    respond_error(&slot, worker_id, &format!("SSH 运行时进程起不来：{error}"));
                    return;
                }
            };
            let target = channel.replace(':', "/");
            match live.invoke(&target, args).await {
                Ok(value) => respond_result(&slot, worker_id, crate::bridge::mp_to_json(&value)),
                // `ssh-handlers.ts` 的业务失败（连接不存在、命令超时）自己包成
                // `{ error }` 走成功回执；这里的 `Err` 只可能是帧层故障。
                Err(error) => respond_error(&slot, worker_id, &error),
            }
        });
        return;
    }

    // ── 扩展 JS 工具（反向 `extension:execute-js-tool`，T-274-B → T-297 真转发）──
    //
    // 这里原来是一句固定失败（照抄旧实现 `stub-reverse-handler.ts:14-20` 的
    // 「no extension runtime configured. Install extensions first.」）。
    // T-297 把 dsh（Cordis）运行时和 `extension-js/*` 方法表都做出来了，
    // 桩就没有存在的理由 —— 再留着它，扩展明明装好了、工具明明能调，
    // agent 也会一直被告知「没装扩展」，然后去换办法、重试、或者跟用户说这个版本没这功能。
    //
    // **通道名不能 `replace(':', "/")`**：worker 发的是 `extension:execute-js-tool`，
    // 方法表里叫 `extension-js/call-tool`（域-了子域 + 语义名），两者不是冒号换斜杠的关系。
    // 写死目标名，比在两边各留一张映射表不容易漂。
    if method.starts_with("extension:") || method.starts_with("plugin-llm:") {
        // worker 发的是「动宾」名（`execute-js-tool`），方法表里是「域/动作」名（`extension-js/call-tool`），
        // 所以不能一律 `replace(':', "/")` —— 两张名字对不上。写死一张小映射，
        // 比在 worker 与 sidecar 各自猜对方的名字不容易漂。
        let target = match method.as_str() {
            "extension:execute-js-tool" => "extension-js/call-tool",
            // `use_capability` 的 inspect 要拿单个工具的 inputSchema。
            // worker 只能 reverse（渲染层不在它的视野里），而扩展运行时在 sidecar，
            // 所以单独给一条「列全部」的通道，worker 自己按 id+名过滤。
            "extension:list-js-tools" => "extension-js/list-tools",
            // T-481：agent 自己写插件再装给自己用 —— 同一套安装流水线的「等到底」版本。
            // 映射写在这里而不是渲染层：worker 看不见渲染层，它只能反向请求。
            "extension:install" => "extension-js/install-sync",
            // T-498 刀 2b：插件提供的模型。worker 只能反向请求，而 adapter 活在 sidecar 的
            // 扩展容器里（每扩展一份 LlmRuntime），所以直连方法表。三条同名同构，
            // 不写 `replace(':', "/")` 是为了与 `extension:` 那组保持同一种「写死映射」写法。
            "plugin-llm:start" => "plugin-llm/start",
            "plugin-llm:pull" => "plugin-llm/pull",
            "plugin-llm:cancel" => "plugin-llm/cancel",
            _ => {
                log_line(&format!("未知的扩展/插件反向请求：{method}"));
                respond_error(
                    worker_slot,
                    worker_id,
                    &format!("未知的扩展/插件反向请求：{method}"),
                );
                return;
            }
        };
        let Some(state) = app.try_state::<AppState>() else {
            respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
            return;
        };
        let sidecar = Arc::clone(&state.sidecar);
        let worker = Arc::clone(&state.worker);
        let slot = Arc::clone(worker_slot);
        // 整份透传：worker 的 `AgentRuntimeExtensionExecutor.cs:69-74` 把
        // `extensionId` / `toolName` / `input` 全写在顶层，
        // handler 读的也是顶层（`input` 已在 handler 里兼容）。
        let args = request_params.clone();
        tauri::async_runtime::spawn(async move {
            let live = match sidecar.ensure(worker).await {
                Ok(live) => live,
                Err(error) => {
                    respond_error(&slot, worker_id, &format!("扩展运行时进程起不来：{error}"));
                    return;
                }
            };
            match live.invoke(target, args).await {
                Ok(value) => respond_result(&slot, worker_id, crate::bridge::mp_to_json(&value)),
                // 业务失败（工具不存在 / execute 抛错）由 handler 自己包成 `{ success: false }`
                // 走成功回执；这里的 `Err` 只可能是帧层故障。
                Err(error) => respond_error(&slot, worker_id, &error),
            }
        });
        return;
    }

    // ── 其余两路（主进程 method）尚未实现 ──
    //
    // 日志里带完整 method 名，是为了让「哪个工具在 Tauri 版上还瘸着」一眼能查，
    // 而不是让模型拿到一句笼统的失败去猜自己哪里错了。
    log_line(&format!(
        "反向请求 `{method}` 属于主进程 method，Tauri 侧尚未实现"
    ));
    respond_error(
        worker_slot,
        worker_id,
        &format!("Tauri 壳尚未实现该反向请求：{method}"),
    );
}

/// 把请求转给渲染端，并安排一个超时兜底。
fn route_to_renderer(
    app: &AppHandle,
    worker_slot: &Arc<OnceLock<Arc<Worker>>>,
    worker_id: MpValue,
    method: &str,
    request_params: MpValue,
) {
    let Some(state) = app.try_state::<AppState>() else {
        log_line("反向请求到达时 AppState 尚未就绪，丢弃");
        respond_error(worker_slot, worker_id, "壳尚未就绪：AppState 未初始化");
        return;
    };
    let Some(worker) = worker_slot.get().cloned() else {
        log_line("反向请求到达时 worker 句柄未就绪，丢弃");
        return;
    };

    let request_id = state
        .reverse
        .insert(Arc::clone(&worker), worker_id.clone(), method.to_string());

    // 前端契约：`{ requestId, method, params }`，整体编成 MessagePack 字节。
    let payload = MpValue::Map(vec![
        (MpValue::from("requestId"), MpValue::from(request_id.as_str())),
        (MpValue::from("method"), MpValue::from(method)),
        (MpValue::from("params"), request_params),
    ]);
    let mut bytes = Vec::new();
    if let Err(e) = rmpv::encode::write_value(&mut bytes, &payload) {
        log_line(&format!("反向请求编码失败({method}): {e}"));
        let _ = state.reverse.take(&request_id);
        respond_error(worker_slot, worker_id, "反向请求编码失败");
        return;
    }

    let event_payload = json!({
        "__mpBin": base64::engine::general_purpose::STANDARD.encode(&bytes)
    });
    if let Err(e) = app.emit(RENDERER_TOOL_REQUEST_EVENT, event_payload) {
        log_line(&format!("反向请求 emit({method}) 失败: {e}"));
        let _ = state.reverse.take(&request_id);
        respond_error(worker_slot, worker_id, "反向请求投递渲染端失败");
        return;
    }

    // 超时兜底：前端 `renderer-tool-bridge.ts` 自己也有超时，但它可能整个崩掉、
    // 或者这个 method 它根本没接。壳这一侧必须独立兜住，否则 worker 那一句
    // `await` 就是无期徒刑。
    let handle = app.clone();
    let timeout = response_timeout(method);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(timeout).await;
        let Some(state) = handle.try_state::<AppState>() else {
            return;
        };
        if let Some(entry) = state.reverse.take(&request_id) {
            log_line(&format!(
                "反向请求超时未回执：method={} requestId={request_id}",
                entry.method
            ));
            let _ = entry
                .worker
                .request(
                    "agent/reverse-response",
                    MpValue::Map(vec![
                        (MpValue::from("id"), entry.worker_id),
                        (
                            MpValue::from("error"),
                            MpValue::from(format!("渲染端超时未回执：{}", entry.method)),
                        ),
                    ]),
                    Some(RESPONSE_SEND_TIMEOUT),
                )
                .await;
        }
    });
}

/// 渲染端回执，转给 worker。
///
/// `args` 是 `{ requestId, result?, error? }` —— 前端 `renderer-tool-bridge.ts` 的
/// `sendRendererToolResponse` 原样发过来的。
pub fn complete(app: &AppHandle, args: &MpValue) -> Result<JsonValue, String> {
    let inner = args.as_map().ok_or("回执不是 map")?;

    let request_id = inner
        .iter()
        .find(|(k, _)| k.as_str() == Some("requestId"))
        .and_then(|(_, v)| v.as_str())
        .map(|s| s.to_string())
        .ok_or("回执缺 requestId")?;

    let state = app.state::<AppState>();
    let entry = state
        .reverse
        .take(&request_id)
        .ok_or_else(|| format!("回执对应的请求不存在或已超时: {request_id}"))?;

    let mut response = vec![(MpValue::from("id"), entry.worker_id)];
    let error = inner
        .iter()
        .find(|(k, _)| k.as_str() == Some("error"))
        .and_then(|(_, v)| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty());

    if let Some(error) = error {
        response.push((MpValue::from("error"), MpValue::from(error)));
    } else {
        let result = inner
            .iter()
            .find(|(k, _)| k.as_str() == Some("result"))
            .map(|(_, v)| v.clone())
            .unwrap_or(MpValue::Nil);
        response.push((MpValue::from("result"), result));
    }

    let worker = Arc::clone(&entry.worker);
    let method = entry.method.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = worker
            .request(
                "agent/reverse-response",
                MpValue::Map(response),
                Some(RESPONSE_SEND_TIMEOUT),
            )
            .await
        {
            log_line(&format!("回执发送失败(method={method}): {e}"));
        }
    });

    Ok(json!({ "ok": true }))
}

/// 回一个明确的错误给 worker —— 让它拿到失败结果继续跑，而不是静默挂死。
fn respond_error(worker_slot: &Arc<OnceLock<Arc<Worker>>>, worker_id: MpValue, message: &str) {
    let Some(worker) = worker_slot.get().cloned() else {
        log_line(&format!("{message}（worker 句柄未就绪，无法回执）"));
        return;
    };
    let response = MpValue::Map(vec![
        (MpValue::from("id"), worker_id),
        (MpValue::from("error"), MpValue::from(message)),
    ]);
    tauri::async_runtime::spawn(async move {
        if let Err(e) = worker
            .request("agent/reverse-response", response, Some(RESPONSE_SEND_TIMEOUT))
            .await
        {
            log_line(&format!("错误回执发送失败: {e}"));
        }
    });
}

/// 回一个成功结果给 worker。与 [`respond_error`] 对称 —— 两条路都存在，
/// 才不会有人为了「总得回点东西」而把成功也塞进 error 通道。
fn respond_result(worker_slot: &Arc<OnceLock<Arc<Worker>>>, worker_id: MpValue, result: JsonValue) {
    let Some(worker) = worker_slot.get().cloned() else {
        log_line("worker 句柄未就绪，成功回执发不出去");
        return;
    };
    let response = MpValue::Map(vec![
        (MpValue::from("id"), worker_id),
        (MpValue::from("result"), crate::bridge::json_to_mp(&result)),
    ]);
    tauri::async_runtime::spawn(async move {
        if let Err(e) = worker
            .request("agent/reverse-response", response, Some(RESPONSE_SEND_TIMEOUT))
            .await
        {
            log_line(&format!("成功回执发送失败: {e}"));
        }
    });
}

/// 剥掉 worker 的工具调用外壳，取出真正的工具参数。
///
/// ## 形状
///
/// worker 的各个 executor 发反向请求时统一包一层：
///
/// ```text
/// { toolName: "CronAdd", input: { name, prompt, schedule }, parameters?: {…} }
/// ```
///
/// 而 `cron::handle` 这类**正反两用**的实现吃的是扁平参数（正向是渲染层直接传的）。
///
/// ## 判据
///
/// **有 `input` 且是 Map 就用它，否则用原参数**。两点都不能省：
///
/// - 写成「必须有 `input`」⇒ 正向调用（本来就扁平）会被挡掉；
/// - 写成「`input` 存在就用」⇒ 碰到 `input: null` 会拿到 Nil，
///   然后所有字段校验一起报「缺参数」，看不出真原因。
///
/// 与旧实现 `cron-reverse-handler.ts:76` 的 `(raw.input ?? raw)` 同一个意思。
fn unwrap_tool_input(params: &MpValue) -> MpValue {
    if let MpValue::Map(entries) = params {
        for (key, value) in entries {
            if key.as_str() == Some("input") && matches!(value, MpValue::Map(_)) {
                return value.clone();
            }
        }
    }
    params.clone()
}

/// 把 `input` 里的键**合并**进顶层，顶层已有的优先。
///
/// ## 为什么图像这条路不能直接 `unwrap_tool_input`
///
/// `image:generate` 的 payload 长这样（`AgentRuntimeImageGenerateExecutor.cs:71-98`）：
///
/// ```text
/// { prompt, count, size?, quality?, imageProviderId?, imageModelId?, input: {…}, parameters: {…} }
/// ```
///
/// **扁平字段在外层**，`input` 只是模型原始参数的附带一份。而
/// `imageProviderId` / `imageModelId` 来自用户设置，**只在**外层。
/// 用 `unwrap_tool_input` 剥一次，这两个字段就没了 ⇒ 显式图片路由被静默忽略，
/// 用户明明选了模型却按默认服务商出图 —— 与旧实现 S-173 要禁止的「悄悄替换」
/// 是同一类错。
///
/// 旧实现也印证了这一点：`reverse-handlers/index.ts:31` 把整个 params 直接交给
/// `handleImageGenerate`，那边读的就是 `params.prompt` / `params.imageProviderId`。
///
/// 合并而不是二选一，是为了「外层缺的键还能从 `input` 兜回来」——
/// 将来 worker 若把某个字段挪进 `input` 也不会突然失效。
fn merge_tool_input(params: &MpValue) -> MpValue {
    let MpValue::Map(entries) = params else {
        return params.clone();
    };
    let Some(MpValue::Map(input_entries)) = entries
        .iter()
        .find(|(key, _)| key.as_str() == Some("input"))
        .map(|(_, value)| value)
    else {
        return params.clone();
    };

    let mut merged: Vec<(MpValue, MpValue)> = input_entries.clone();
    for (key, value) in entries {
        match merged.iter_mut().find(|(existing, _)| existing == key) {
            // 外层优先：`input` 里同名的键被覆盖
            Some(slot) => slot.1 = value.clone(),
            None => merged.push((key.clone(), value.clone())),
        }
    }
    MpValue::Map(merged)
}

#[cfg(test)]
mod tests;
