//! 通道分派链（T-239 从 `bridge.rs` 拆出）。
//!
//! ## 顺序即契约
//!
//! 1. worker 直通（`worker/*`、`sidecar:*`、渲染端回执）
//! 2. 需要 await worker 的诊断（`diagnostics:memory`）
//! 3. 壳自己实现的能力（fs / dialog / git / cron / … / launcher）
//! 4. `THIN_FORWARDERS` 表里按 electron 侧映射转发
//! 5. 兜底：按 worker 命名规律推断，失败就明确报错
//!
//! **每一步的先后都不能随手调**：`fs::handle` 必须早于 `local_channel`（`shell:openWithApp`
//! 两边都想要，由 fs 统一收口）；`draft::handle` / `cron::handle` / `image_fetch::handle`
//! 必须早于 `THIN_FORWARDERS`，否则会落到兜底猜错。每条前面的注释写的就是这个理由。

use std::sync::Arc;

use rmpv::Value as MpValue;
use serde_json::json;

use super::forwarders::{ParamShape, THIN_FORWARDERS};
use super::local_channel::local_channel;
use super::value::{empty_map, json_to_mp, map_get, map_str, mp_to_json};
use super::worker_call::{
    call_worker, call_worker_mp, fetch_rendered, guess_worker_method, normalize_web_fetch,
};
use super::AppState;

pub(super) async fn dispatch(
    app: &tauri::AppHandle,
    state: &AppState,
    caller_window: &str,
    channel: &str,
    args: MpValue,
) -> Result<MpValue, String> {
    // ── 1. worker 直通 ──
    match channel {
        "worker/ping" => return call_worker(&state.worker, "worker/ping", json!({})).await,
        // T-135：**渲染进程内的状态广播，壳这里直接接住丢掉**。
        //
        // 它由 `agent-store/slices/session-slice.ts` 的 `setRunning` /
        // `setSessionStatus` 发出（经 `ipcClient.send`，走 MESSAGEPACK_SEND_CHANNELS），
        // 设计用途是「把一个窗口的状态同步给别处」。
        //
        // 但这条链路**在 Electron 侧就是死的**（已核实，不是推测）：
        //   - `src/main` 全树 `ipcMain.on(` 命中数 **0**，没有任何接收方；
        //   - 渲染层 `on(IPC.AGENT_RUNTIME_SYNC)` 订阅方 **0**（只有 emit 方）。
        // 也就是说它发出去之后谁也不接，是纯粹的空转。
        //
        // 在壳里不接的后果不是「功能缺失」，而是**每 7 秒刷两条 WARN**：
        // `未登记 channel` + `兜底猜错 agent-runtime:sync → agent-runtime/sync`。
        // 因为兜底会把它转发给 worker，而 worker 没有这个方法 —— 一次注定失败的
        // RPC，还会把 `unhandledChannels` 诊断计数顶起来，让真正没接的域被淹没。
        //
        // 所以这里显式接住、返回 null，**语义与 Electron 完全一致**（发了没人接）。
        // 不删渲染层那条：那样会和旧实现分叉，将来同步旧实现时又要合回去。
        "agent-runtime:sync" => return Ok(MpValue::Nil),
        // T-039：会话缓存驻留规模。诊断用，走显式映射而不是靠 guessing ——
        // 这条通道的用途就是「确认 static 字典有没有无限膨胀」，它自己不能是猜出来的。
        "worker/session-cache" => {
            return call_worker(&state.worker, "worker/session-cache", json!({})).await
        }
        // ── sidecar 诊断（T-150 步骤 1）──
        //
        // 三条通道，职责严格分开：
        //   `sidecar:status`  **只看不动**（不会因为有谁看一眼就 fork 进程）
        //   `sidecar:start`   显式拉起
        //   `sidecar:ping`    拉起后走一遍 `壳 → sidecar → worker` 全链，验证转发桥
        //
        // 分开的原因：合并成一条「status 顺手启动」会让懒启动名存实亡 ——
        // 界面上一刷新状态就常驻一个 Node 进程，白给 40–60 MB。
        // T-526 刀 5：更新运行时前必须先把 sidecar 停掉（T-377 口径）。
        // 不提供这条，替换 `<版本>/` 目录时 node.exe 正被占用，Windows 上删不掉，
        // 用户看到的会是「更新失败：目录删不掉」—— 那是我们没先停，不是磁盘问题。
        "sidecar:stop" => {
            state.sidecar.shutdown().await;
            return Ok(json_to_mp(&state.sidecar.status_json().await));
        }
        "sidecar:status" => return Ok(json_to_mp(&state.sidecar.status_json().await)),
        // T-526 刀 7：卸载运行时。先停 sidecar 再删 —— 与「更新」同一个理由，
        // node.exe 被占着时 Windows 删不掉目录，用户会看到一句话不像的失败。
        "runtime-node:remove" => {
            state.sidecar.shutdown().await;
            return crate::runtime_node::remove(&state.data_dir).map(|value| json_to_mp(&value));
        }
        // T-527 刀 3：卸载 PowerShell 7 运行时。**不用**停 sidecar —— 那是 node 进程，
        // 跟 pwsh 无关；占着目录的是用户的终端，由删除失败的那条可读错误兜住。
        "runtime-pwsh:remove" => {
            return crate::runtime_pwsh::remove(&state.data_dir).map(|value| json_to_mp(&value));
        }
        "sidecar:start" => {
            return match state.sidecar.ensure(Arc::clone(&state.worker)).await {
                Ok(live) => Ok(json_to_mp(&json!({
                    "ok": true,
                    "pid": live.pid(),
                }))),
                Err(error) => Ok(json_to_mp(&json!({ "ok": false, "error": error }))),
            };
        }
        "sidecar:ping" => {
            let live = match state.sidecar.ensure(Arc::clone(&state.worker)).await {
                Ok(live) => live,
                Err(error) => {
                    return Ok(json_to_mp(&json!({ "ok": false, "error": error })));
                }
            };
            // 这一段是转发桥的**端到端证据**：ping 由 sidecar 应答（证明壳→sidecar 通），
            // worker-echo 由 sidecar 反过来请壳转给 worker（证明 sidecar→壳→worker 通）。
            let ping = live.invoke("sidecar/ping", MpValue::Map(vec![])).await;
            let echo = live
                .invoke(
                    "sidecar/worker-echo",
                    MpValue::Map(vec![(
                        MpValue::from("method"),
                        MpValue::from("worker/ping"),
                    )]),
                )
                .await;

            return Ok(json_to_mp(&json!({
                "ok": ping.is_ok() && echo.is_ok(),
                "pid": live.pid(),
                "ping": ping.map(|v| mp_to_json(&v)).map_err(|e| e),
                "workerEcho": echo.map(|v| mp_to_json(&v)).map_err(|e| e),
            })));
        }
        // `sidecar:channels` 是**真运行时**（`runtime.mjs`）才有的方法。
        // 拿它当判据，比看进程在不在准 —— 进程活着但跑的是骨架入口时，
        // 这里会明确回「未实现方法」，一眼看出加载的是哪一套。
        "sidecar:channels" => {
            let live = match state.sidecar.ensure(Arc::clone(&state.worker)).await {
                Ok(live) => live,
                Err(error) => {
                    return Ok(json_to_mp(&json!({ "ok": false, "error": error })));
                }
            };
            return match live.invoke("sidecar/channels", MpValue::Map(vec![])).await {
                Ok(value) => Ok(json_to_mp(&json!({ "ok": true, "channels": mp_to_json(&value) }))),
                Err(error) => Ok(json_to_mp(&json!({ "ok": false, "error": error }))),
            };
        }
        "worker:request" => {
            let method = map_str(&args, "method").ok_or("worker:request 缺 method")?;
            let params = map_get(&args, "params").cloned().unwrap_or_else(empty_map);
            return call_worker_mp(&state.worker, &method, params).await;
        }
        "worker:request:with-id" => {
            let method = map_str(&args, "method").ok_or("with-id 缺 method")?;
            let params = map_get(&args, "params").cloned().unwrap_or_else(empty_map);
            return call_worker_mp(&state.worker, &method, params).await;
        }
        "worker:request:cancel" => {
            let cancel_id = map_str(&args, "cancelId").unwrap_or_default();
            // worker 对 worker/cancel 不回包，这里直接返回已提交
            let _ = call_worker(&state.worker, "worker/cancel", json!({ "cancelId": cancel_id })).await;
            return Ok(json_to_mp(&json!({ "cancelled": true })));
        }
        // 渲染端反向请求的回执（`reverse.rs` 那条链的最后一跳）：
        // 前端 `renderer-tool-bridge.ts` 的 `sendRendererToolResponse` 发到这里。
        // channel 带 `:msgpack` 后缀，`bridge_invoke` 已剥掉 —— 这里匹配的是裸名。
        "sidecar:renderer-tool-response" => {
            return crate::reverse::complete(app, &args).map(|value| json_to_mp(&value));
        }
        _ => {}
    }

    // ── 2. 诊断：必须 await worker（托管堆只有 worker 自己知道），
    //       所以放在这里而不是 `local_channel`（那个是同步的）。 ──
    if channel == "diagnostics:memory" {
        let mut snapshot = state.memory.json_or_capture(&state.worker).await;
        // 顺带挂上「未登记 channel」统计：内存面板是唯一一个一直在看的诊断入口，
        // 把壳的健壮性指标放这儿，坏掉一块时不用翻日志就能看出是哪一域。
        let unhandled: Vec<serde_json::Value> = crate::log::unhandled_summary()
            .into_iter()
            .map(|(domain, count)| json!({ "domain": domain, "count": count }))
            .collect();
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("unhandledChannels".to_string(), json!(unhandled));
            // 活着的原生子 WebView 数（T-102）。泄漏排查要看得到它：
            // 每块面板都是一个独立 WebView2，只加不减就是内存曲线持续抬头的原因。
            object.insert("paneCount".to_string(), json!(state.panes.len()));
            // sidecar 状态（T-150）。**不触发启动** —— 诊断入口不能因为被看一眼
            // 就 fork 一个 Node 进程，那样「懒启动」就名存实亡了。
            object.insert("sidecar".to_string(), state.sidecar.status_json().await);
        }
        return Ok(json_to_mp(&snapshot));
    }

    // ── 3. 壳自己实现的能力 ──
    // 文件监听走单独入口：要 emit 事件，得拿 AppHandle，签名跟 local_channel 不同。
    if let Some(result) = crate::fs::handle_watch(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 文件读写 / glob / grep 等请求-响应型（T-006）。
    // 必须排在 local_channel 之前：`shell:openWithApp` 两处都想要，
    // 由 fs 模块统一收口，避免两个地方各写一份语义。
    if let Some(result) = crate::fs::handle(channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 目录 / 文件选择对话框（T-006）。会阻塞到用户选完，所以也不能放同步的 local_channel。
    if let Some(result) = crate::dialog::handle(app, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // Git（T-008）：32 个 channel 压到 5 个 worker 方法，必须 await，所以放在同步段之后。
    if let Some(result) = crate::git::handle(&state.worker, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 输入框草稿（T-012）：纯本地文件，**必须早于 THIN_FORWARDERS**。
    // 那三条 `input-draft*` 映射已经删了，但留这条注释防止有人再"顺手"加回去 ——
    // worker 侧没有 `input-draft/*` 方法，转发只会失败。
    if let Some(result) = crate::draft::handle(&state.data_dir, channel, &args) {
        return result;
    }
    // 定时任务（T-013 / T-192）：DB 半边在 `cron.rs`，调度器在 `cron_scheduler.rs`。
    // 必须在 THIN_FORWARDERS 之前 —— 否则 `cron:list` 会被猜成 `cron/list`（worker 无此方法）。
    if let Some(result) =
        crate::cron::handle(app, &state.worker, &state.cron, channel, &args).await
    {
        return result.map(|value| json_to_mp(&value));
    }
    // 会话跟进（T-088）：七条通道要在壳里做「写库 + claim + 推事件」三件事，
    // 不是纯透传 —— `renderer-ready` 还要立刻扫一轮。必须在 THIN_FORWARDERS 之前，
    // 否则会被兜底猜成 `session-follow-up/create`（worker 真实名是
    // `db/session-follow-ups-create`，差两层，必失败）。
    if let Some(result) = crate::follow_up::handle(app, &state.worker, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // Web fetch（T-010）：worker 有 `web/fetch`，但返回可能是**字符串化的 JSON**
    // （`web-fetch-handlers.ts:26` 的 `normalizeNativeResult`），必须在这里解开。
    if channel == "web:fetch" {
        let result = call_worker_mp(&state.worker, "web/fetch", args).await;
        return Ok(json_to_mp(&normalize_web_fetch(result)));
    }
    // 浏览器渲染抓取（T-096）：旧实现开隐藏 BrowserWindow 载页再取 outerHTML，
    // 只服务 `renderMode: 'rendered'` 的两个引擎 —— 百度（`engines.ts:19-27`）
    // 与 GitHub（`:72-80`）。壳这边不起 webview，理由见 `fetch_rendered` 的注释。
    if channel == "web:fetch-rendered" {
        return Ok(json_to_mp(&fetch_rendered(&state.worker, &args).await));
    }
    // 通用 HTTP 转发（T-015）：oauth / copilot 两处登录相关调用全靠它。
    // worker 的 `web/fetch` 顶不上（GET-only、只认 urls 数组），必须壳自己出网。
    if let Some(result) = crate::http::handle(channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 远程图片抓取（T-208）：`http::handle` 的 body 走 `from_utf8_lossy`，图片字节
    // 会被替换成 U+FFFD，所以另起一条只做「抓字节 → base64」。必须在
    // THIN_FORWARDERS 之前 —— 否则 `image:fetch-base64` 会被猜成
    // `image/fetch-base64`，worker 没有这个方法。
    if let Some(result) = crate::image_fetch::handle(channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 插件管理里壳要动手的两条（T-068）：open-folder 要先问 worker 路径再开目录，
    // aggregate-info 要读 manifest 与同步状态。早于兜底 ——
    // 否则会被猜成 `extension/open-folder`、`extension/aggregate-info`，worker 都没有。
    if let Some(result) = crate::extension::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 生成图片落盘（T-068）：截图没给 targetPath 时由壳决定落点，
    // 必须落在会话沙箱内，否则 agent 读不回自己刚产出的文件。
    // 早于兜底 —— 否则会被猜成 `image/persist-generated`，worker 没这个方法。
    if let Some(result) = crate::image::handle(state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 剪贴板图片（T-074）：read 读本目录文件转 data URL，write 解码后写系统剪贴板。
    // 两条都**永远返回 Ok + { error }**，跟旧实现一致 —— 抛 Err 会让 msgpack 线上的
    // `result?.error` 拿到 undefined，错误被彻底吞掉。
    // 早于兜底 —— 否则会被猜成 `clipboard/read-image`，worker 没这个方法，
    // 表现是剪贴板窗口图片全成占位图标、复制图片静默失败。
    if let Some(result) = crate::clipboard::handle(app, state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // MCP 服务器清单（T-076）：**壳本地读** `{dataDir}/mcp-servers.json`。
    // 旧实现就是主进程直接读文件，不经 worker。早于兜底 —— 否则会猜成 `mcp/list`，
    // worker 零注册，表现是 MCP 面板永远「一个 server 都没配」，内置代码图谱也消失。
    if let Some(result) = crate::mcp::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // SSH（T-181）：整域转发给 sidecar —— 连接池与 SFTP 都在 Node `ssh2` 上。
    // 必须早于兜底 —— 否则会被猜成 `ssh/connection/list` 发给 worker，worker 零注册，
    // 表现是设置页 SSH 面板一片空白、新建连接保存不了，而且**不报错**。
    if let Some(result) = crate::ssh::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 终端（T-182）：整域转发给 worker 的 C# ConPTY（T-632 起旧 Node 后端已下架）。
    // 必须早于兜底 —— 兜底只会把冒号换成斜杠直发 worker、不拌返回形状；
    // 而 `terminal.rs::adapt` 要把它摊成渲染层认的 `{id, shell, …}` / 数组，
    // 否则终端 dock 打不开、或者打开了但输入没有任何回显，而且**不报错**。
    if let Some(result) = crate::terminal::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 文件变更集（T-075）：四条 `agent:changes:*`。前两条转发到 worker 的
    // `agent-changes/*`（真实方法名带横线，旧映射全错），后两条要**多步编排**
    // （先 get-hydrated 拿整棵，再逐个 rollback），不能走透传。
    // 早于兜底 —— 否则会被猜成 `agent/changes-diff-content` 之类，worker 全没有，
    // 表现是变更卡片 diff 打不开、「撤销这个文件 / 撤销整轮」点了没反应且不报错。
    if let Some(result) = crate::agent_changes::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 技能目录（T-068）：`skills:open-folder` 要**先 await worker 拿路径、再开文件夹**，
    // 所以不能放同步的 `local_channel`。必须早于兜底 —— 否则会被猜成
    // `skills/open-folder`，worker 没这个方法，表现是「点开文件夹没反应」。
    if let Some(result) = crate::skills::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 渠道配置层（T-153）：`plugin:list` / `add` / `update` / `remove` /
    // `settings-get` / `settings-set` / `list-providers`。
    // 这些只读写 worker 的 `plugins.json`，不需要渠道运行时，所以能在壳里做完。
    // 必须早于兜底 —— 否则会被猜成 `plugin/list`，worker 零注册，
    // 表现是整个渠道面板打不开（实测抛「channel 在壳侧没有实现」）。
    if let Some(result) = crate::channel::handle(app, &state.worker, &state.sidecar, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 插件视图窗口（T-084）：点侧边栏里插件声明的 views[] 要真开一个窗口。
    // 必须早于兜底 —— 否则会被猜成 `plugin/open`，worker 零注册，
    // 表现是点了毫无反应（渲染层 `result` 是 undefined，连 toast 都不弹）。
    if let Some(result) = crate::plugin_view::handle(app, state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 应用更新（T-190）：查版本 / 下载 / 安装全交给 `tauri-plugin-updater`，
    // 壳侧只做快照翻译与进度节流（详见 `updater.rs` 头注释）。
    // 必须早于兜底 —— 否则 `update:status` 会被猜成 `update/status` 发给 worker，
    // 而 `use-app-updater.ts:68` 的 catch 会把这个错误静默吞掉。
    if let Some(result) = crate::updater::handle(app, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 桌面控制（T-037 的正向入口）：`reverse.rs` 那条是 worker 反向请求，这里补渲染层
    // 直接 invoke 的那条。四条通道都登记在 `MESSAGEPACK_INVOKE_CHANNELS` 里
    //（`messagepack-channel-routing.ts:127-130`），是正经的 invoke 面 —— 不接的话会落到
    // 兜底猜成 `desktop/screenshot-capture`，worker 零注册，报 `Unsupported method`，
    // 看着像 worker 缺方法，实际是壳少一个分支。
    //
    // 必须 `spawn_blocking`：4K 全屏 `BitBlt` + PNG 编码几百毫秒，`type` 还能带上
    // 按键间隔，就地做完会把这条 IPC 的 async 执行器占住。
    if crate::desktop::is_desktop_method(channel) {
        let app = app.clone();
        let method = channel.to_string();
        let args = args.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            crate::desktop::handle_reverse(&app, &method, &args)
        })
        .await
        .map_err(|error| format!("桌面操作执行失败：{error}"))?;
        return Ok(json_to_mp(&result));
    }
    // 内置浏览器 / 免费对话的原生子 WebView（T-102）。必须早于兜底 ——
    // `pane:*` 在 worker 侧没有对应方法，兜底会猜成 `pane/create` 直接失败。
    // 也必须是**同步段**：`add_child` 自己要跑一次主线程往返，放在 async 里没有好处；
    // 它内部已经有同步等回执。
    if let Some(result) = crate::pane::handle(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 快捷启动（T-175）：`launcher:*` 共 23 条，壳本地全实现。
    // **必须早于兜底** —— 否则会被猜成 `launcher/get-config`，worker 零注册，
    // 渲染层把 `{error}` 当配置对象读，设置页空白且按快捷键无反应，日志无异常。
    // 也早于 `local_channel`：这里要读写 `state.launcher` / `state.launcher_index`，
    // 那两个字段只有本模块认识，塞进 `local_channel` 会让那个匹配臂继续变长。
    if let Some(result) = crate::launcher::handle(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // Node 运行时按需下载（T-526）：`runtime-node:status|ensure|cancel` 三条全在壳里。
    // **必须早于兜底** —— worker 侧没有这几个方法，落到兜底会被猜成
    // `runtime-node/status`（斜杠版），一次注定失败的 RPC，还会污染「未接通道」诊断。
    // 也早于 `local_channel`：运行时目录就在 `state.data_dir` 下面。
    if let Some(result) = crate::runtime_node::handle(app, &state.data_dir, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // PowerShell 7 运行时（T-527 刀 3）：`runtime-pwsh:*` 同理必须早于兜底。
    if let Some(result) = crate::runtime_pwsh::handle(app, &state.data_dir, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    if let Some(result) = local_channel(app, state, caller_window, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }

    // ── 4. 映射表 ──
    if let Some((_, method, shape)) = THIN_FORWARDERS.iter().find(|(ch, _, _)| *ch == channel) {
        return match shape {
            ParamShape::AsIs => call_worker_mp(&state.worker, method, args).await,
            ParamShape::Wrap(key) => {
                let params = MpValue::Map(vec![(MpValue::from(*key), args)]);
                call_worker_mp(&state.worker, method, params).await
            }
            // 不包装：直接下发原始 payload（裸字符串 / 裸数组）。
            // 不能走 `call_worker_mp` —— 它会把标量兜成 `{ value }`，正是 T-151 的坑。
            ParamShape::Bare => state.worker.request(method, args, None).await,
        };
    }

    // ── 5. 兜底：按 worker 命名规律推断 ──
    //
    // ⚠️ 这一层是**已知的债**。实测 365 个 channel 里只有少数能靠猜命中
    //    worker 的真实方法名（见 `docs/tauri-ipc-coverage.md`）。
    //
    // 行为从「静默假成功」收紧成「显式失败」，理由见下：worker 对不存在的方法
    // 回的是 `{ error: "Unsupported method: x/y" }`，**HTTP/管道层面是一次成功调用**。
    // 渲染层拿到一个对象、`catch` 不触发、`result.ok` 也不是 false —— 于是
    // `window.api.invoke('launcher:get-config')` 会「成功」返回一个 `{error}`，
    // 界面把它当成配置对象读，字段全是 undefined。用户看到的是点了没反应，
    // 日志里也没有异常。CDP 实测 14 条分母外通道里 11 条是这种形态。
    //
    // 现在把这种「猜错」转成 Err，让渲染层的 catch 能兜住、能 toast、能报日志。
    // 仍然**不**把未知 channel 一律判死 —— 只有 worker 明确说不认识这个方法才算失败，
    // 真正的业务错误（worker 回了别的 error）原样透传，不改语义。
    let guessed = guess_worker_method(channel);
    crate::log::log_unhandled_channel(channel, &guessed);
    match call_worker_mp(&state.worker, &guessed, args).await {
        Ok(value) => {
            if let Some(missing) = unsupported_worker_method(&value) {
                crate::log::log_from(
                    "bridge",
                    &format!("兜底猜错 {channel} → {guessed}：worker 不认识这个方法（{missing}）"),
                );
                Err(format!(
                    "channel `{channel}` 在壳侧没有实现（兜底猜成 `{guessed}`，worker 不认识）"
                ))
            } else {
                Ok(value)
            }
        }
        Err(error) => Err(error),
    }
}

/// worker 回 `{ error: "Unsupported method: x/y" }` 时取出那句话。
///
/// 判据收紧到前缀 `Unsupported method`：worker 的业务错误也是 `{error: "..."}`，
/// 那些必须原样透传，不能被这里误判成「通道不存在」。
pub(crate) fn unsupported_worker_method(value: &MpValue) -> Option<String> {
    let MpValue::Map(entries) = value else {
        return None;
    };
    for (key, val) in entries {
        if key.as_str() != Some("error") {
            continue;
        }
        let text = val.as_str()?;
        if text.starts_with("Unsupported method") {
            return Some(text.to_string());
        }
        return None;
    }
    None
}
