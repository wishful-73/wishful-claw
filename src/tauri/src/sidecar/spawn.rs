//! sidecar 进程生命周期与入站分派（T-150）。
//!
//! ## 启动顺序
//!
//! ```text
//! fork（piped stdin/stdout/stderr, kill_on_drop）
//! → 起 stderr 泵（日志只能走 stderr，stdout 是帧流）
//! → 起 stdout 读循环（回包 / call 转发 / event 转发）
//! → 发 hello 握手 → 轮询 ready（15s 上限）
//! ```
//!
//! ## 握手为什么要轮询
//!
//! `ready` 标志由读循环置位，而起循环和读循环是两个 task。轮询（50ms）
//! 比另开一个 oneshot 简单，且顺带能检测「进程提前退出」—— 干等满 15s 再报
//! 「握手超时」会让人去查网络，真实原因是 node 起不来。

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::oneshot;

use crate::worker::{log_line, Worker};

use super::entry::{resolve_entry, resolve_node_with_source, NodeSource};
use super::frame::{
    encode_call_result, encode_hello, encode_invoke, encode_map_value, mp_bool, mp_get, mp_str,
    mp_u64, read_frame,
};
use super::{app_handle, FORWARD_TIMEOUT, INVOKE_TIMEOUT, READY_TIMEOUT};

/// 等回包的一方。key 是壳自己生成的 id。
pub(super) type PendingMap = HashMap<u64, oneshot::Sender<Result<MpValue, String>>>;

/// T-378：这条命的 sidecar 是否已经 ready 过一次。
///
/// 用来区分「首启」与「重启」—— 只有重启才该给渲染层补发 `reconnected`
/// （与 S-191 的 `everConnected` 同一个意思）。
static EVER_READY: AtomicBool = AtomicBool::new(false);

/// T-378：把 sidecar 的存活变化告诉渲染层。
///
/// ## 为什么必须由壳来发
///
/// 渲染端订阅的 `sidecar:lifecycle` 原本由 `src/host/lib/native-worker.ts::closeWorker`
/// 发出 —— 那是 Electron 旧实现的结构：worker 与 sidecar 宿主在同一进程里。
/// 换到 Tauri 壳之后，sidecar 是**壳的子进程**，`src/host` 是 sidecar 自己的打包源，
/// 那段 `safeSendMessagePackToAllWindows` 在 sidecar 里跑的时候一个窗口都没有 —— 空操作。
///
/// 实测（2026-11-18）：`taskkill /pid <sidecar> /f` 之后，渲染层日志里
/// **一条 `terminal-store` 记录都没有** —— 断连信号根本没到。
/// 所以 T-378 刀 1「断开即标死」的接线要成立，必须先有这条发出方。
fn notify_lifecycle(state: &str) {
    let Some(app) = app_handle() else {
        log_line(&format!(
            "sidecar 生命周期 {state} 到达时壳尚未注入 AppHandle，无法通知渲染层"
        ));
        return;
    };
    log_line(&format!("sidecar 生命周期 → 渲染层: {state}"));
    // `source` 用来区分两种断连（T-632）：渲染层只对 worker 断连收尾 pty / 子 agent。
    crate::events::emit_to_renderer(
        &app,
        "sidecar:lifecycle",
        json!({ "state": state, "source": "sidecar" }),
    );
}

pub struct Sidecar {
    /// 写请求给它。`Mutex` 是因为帧是变长、并发写会撕裂字节流。
    stdin: tokio::sync::Mutex<ChildStdin>,
    pending: Arc<Mutex<PendingMap>>,
    next_id: AtomicU64,
    /// 当前进程 pid。诊断与日志读它。
    pid: AtomicU64,
    /// 是否已握手就绪。未就绪时调用直接失败、**不排队** ——
    /// 排队会让「启动渠道」看起来卡住，而真实原因只是 sidecar 没起来。
    ready: AtomicBool,
    child: Mutex<Option<Child>>,
    /// 应用退出标记：置位后不再自动重启。
    shutting_down: AtomicBool,
}

impl Sidecar {
    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }

    pub fn pid(&self) -> u64 {
        self.pid.load(Ordering::SeqCst)
    }

    /// 请 sidecar 干活（`kind:"invoke"`）。用于 `plugin:start` 这类运行时通道。
    pub async fn invoke(&self, method: &str, params: MpValue) -> Result<MpValue, String> {
        if !self.is_ready() {
            return Err(format!("sidecar 未就绪，无法调用 {method}"));
        }

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| "sidecar pending 表被毒化".to_string())?;
            pending.insert(id, tx);
        }

        if let Err(error) = self.write_frame(encode_invoke(id, method, params)?).await {
            if let Ok(mut pending) = self.pending.lock() {
                pending.remove(&id);
            }
            return Err(error);
        }

        match tokio::time::timeout(INVOKE_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("sidecar 通道断开: {method}")),
            Err(_) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(&id);
                }
                Err(format!(
                    "sidecar 请求超时（{}s）: {method}",
                    INVOKE_TIMEOUT.as_secs()
                ))
            }
        }
    }

    async fn write_frame(&self, frame: Vec<u8>) -> Result<(), String> {
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(&frame)
            .await
            .map_err(|e| format!("写 sidecar stdin 失败: {e}"))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("flush sidecar stdin 失败: {e}"))
    }

    /// 停止 sidecar 且不再重启。应用退出时调用。
    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.ready.store(false, Ordering::SeqCst);

        if let Ok(mut pending) = self.pending.lock() {
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("sidecar 已停止".to_string()));
            }
        }

        // 先把 child 从锁里**取出来**再 await。
        //
        // `std::sync::MutexGuard` 不是 `Send`，带着它跨 await 会让整个
        // `bridge_invoke` 的 future 变成非 Send，`#[tauri::command]` 直接编译不过
        // （报错文案是「future returned by bridge_invoke is not Send」，
        // 指向一处看起来跟 IPC 毫无关系的 shutdown）。
        let taken = match self.child.lock() {
            Ok(mut guard) => guard.take(),
            Err(_) => None,
        };
        if let Some(mut child) = taken {
            let pid = child.id().unwrap_or(0);
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
            log_line(&format!("sidecar 已停止（pid={pid}）"));
        }
        self.pid.store(0, Ordering::SeqCst);
    }
}

// ───────────────────────────── 启动 ─────────────────────────────

/// 启动 sidecar 并等它握手就绪。
///
/// 失败时返回**具体原因**（入口不存在 / node 不在 PATH / 秒退 / 握手超时），
/// 这几种的修法完全不同，笼统的「渠道不可用」没用。
pub async fn start(worker: Arc<Worker>) -> Result<Arc<Sidecar>, String> {
    let entry = resolve_entry().ok_or_else(|| {
        "找不到 sidecar 入口（打包版 sidecar/runtime.mjs，dev 为 src/sidecar/dist/runtime.mjs）。\
渠道运行时未安装，渠道只能配置不能启动。先跑 node scripts/build-sidecar.mjs。"
            .to_string()
    })?;
    let (node, node_source) = resolve_node_with_source().ok_or_else(|| {
        "未准备 Node 运行时：本机没找到可用的 node（主版本需 ≥ 20），数据目录里也没有。\
请在插件市场页面点「一键准备」下载运行时后再试。"
            .to_string()
    })?;

    // T-564 判据 3：“这次用的是哪一份 node”必须一眼看出。
    // 旧实现在这里可能拿的是字面量 `node`，连路径都没有，看不出它不属于我们。
    log_line(&format!(
        "启动 sidecar: {node} {}｜node 来源：{}",
        entry.display(),
        node_source.label()
    ));
    if node_source == NodeSource::LocalInstalled {
        log_line(&format!(
            "[info] 用的是本机已装的 node（{node}）：本机有就不必下载；\
其版本与行为由这台机器的安装决定。若要改用我们下载的那份，清掉运行时后重试。"
        ));
    }

    let mut command = Command::new(&node);
    // T-284：node.exe 是 console 子系统程序，不隐藏就会弹一个 cmd 窗口
    // （渠道重载 / sidecar 重启各弹一次）。标准流已经全部走管道，不需要控制台。
    crate::proc::hide_console_async(&mut command);
    command
        .arg(&entry)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Windows 上不加这个，关壳时 sidecar 会变成孤儿常驻
        .kill_on_drop(true);

    // 身份传下去，sidecar 不用自己猜
    if let Ok(dir) = std::env::var("WISHFULCLAW_DATA_DIR") {
        command.env("WISHFULCLAW_DATA_DIR", dir);
    }
    command.env("WISHFULCLAW_INSTANCE_KIND", "sidecar");

    let mut child = command
        .spawn()
        .map_err(|e| format!("启动 sidecar 失败（{node}）：{e}"))?;

    let stdin = child.stdin.take().ok_or("sidecar 没有 stdin")?;
    let stdout = child.stdout.take().ok_or("sidecar 没有 stdout")?;
    let stderr = child.stderr.take();
    let pid = child.id().unwrap_or(0);

    let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

    let sidecar = Arc::new(Sidecar {
        stdin: tokio::sync::Mutex::new(stdin),
        pending: pending.clone(),
        next_id: AtomicU64::new(1),
        pid: AtomicU64::new(pid as u64),
        ready: AtomicBool::new(false),
        child: Mutex::new(Some(child)),
        shutting_down: AtomicBool::new(false),
    });

    // sidecar 的日志只能走 stderr（stdout 是帧流）
    if let Some(stderr) = stderr {
        spawn_stderr_pump(stderr);
    }

    // 读循环：解回包 / 转发 sidecar 的 call 给 worker / 解事件
    spawn_stdout_loop(stdout, pending, sidecar.clone(), worker);

    // 握手
    sidecar.write_frame(encode_hello("local")?).await?;

    let deadline = tokio::time::Instant::now() + READY_TIMEOUT;
    while tokio::time::Instant::now() < deadline {
        if sidecar.is_ready() {
            log_line(&format!("sidecar 已就绪（pid={pid}）"));
            return Ok(sidecar);
        }
        // 进程提前退出要立刻报，不能干等满 15s。
        // 同样不能带锁跨 await —— 只取状态、立刻放锁。
        let exited = match sidecar.child.lock() {
            Ok(mut guard) => guard
                .as_mut()
                .and_then(|child| child.try_wait().ok().flatten()),
            Err(_) => None,
        };
        if let Some(status) = exited {
            return Err(format!(
                "sidecar 启动后立即退出（{status}）。看 [sidecar] 前缀的日志定位原因。"
            ));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let _ = sidecar.shutdown().await;
    Err(format!(
        "sidecar 握手超时（{}s 内没有 ready）",
        READY_TIMEOUT.as_secs()
    ))
}

pub(super) fn spawn_stderr_pump(mut stderr: tokio::process::ChildStderr) {
    tauri::async_runtime::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            match stderr.read(&mut buffer).await {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&buffer[..n]);
                    for line in text.lines() {
                        if !line.trim().is_empty() {
                            forward_stderr_line(line);
                        }
                    }
                }
                Err(error) => {
                    // 这条路断了就没有 sidecar 的任何输出了。消息含「失败」，
                    // 会被 `log_from` 判成 `ERROR` 而永远落盘（T-557）。
                    log_line(&format!("[sidecar] stderr 读取失败: {error}"));
                    break;
                }
            }
        }
    });
}

/// 转一行 sidecar stderr（T-552）。
///
/// - `ERROR` / `WARN`：走 [`crate::log::log_from`]-同级的 `log_filtered`，但在「仅错误」
///   下 `WARN` 会被丢掉 —— 所以 `ERROR` 直接走 `log_filtered("error", …)`，
///   只要用户没把级别调到比 `error` 更严（不存在这一档）就一定落盘。
/// - `INFO`：严格遵守 `logLevel`。插件出口 4xx 就在这里被压掉。
fn forward_stderr_line(line: &str) {
    let prefixed = format!("[sidecar] {line}");
    let level = super::stderr_level::classify(line);
    crate::log::log_filtered(super::stderr_level::level_name(level), "worker", &prefixed);
}

/// sidecar stdout 的读循环。
///
/// 三件事：回包按 id 唤醒等待者、`kind:"call"` 转发给 worker、`kind:"event"` 转发。
/// **转发用 `spawn` 而不是就地 await** —— 否则一条慢请求会把整个读循环堵住，
/// 排在它后面的回包全部收不到（表现是所有调用一起超时）。
pub(super) fn spawn_stdout_loop(
    mut stdout: ChildStdout,
    pending: Arc<Mutex<PendingMap>>,
    sidecar: Arc<Sidecar>,
    worker: Arc<Worker>,
) {
    tauri::async_runtime::spawn(async move {
        loop {
            match read_frame(&mut stdout).await {
                Ok(Some(value)) => dispatch_incoming(value, &pending, &sidecar, &worker),
                Ok(None) => {
                    log_line("sidecar stdout 已关闭（进程退出）");
                    break;
                }
                Err(error) => {
                    log_line(&format!("sidecar 帧解析失败，读循环中止：{error}"));
                    break;
                }
            }
        }

        // 读循环结束 ⇒ 进程已死。唤醒所有等待者，别让它们卡到超时。
        sidecar.ready.store(false, Ordering::SeqCst);
        sidecar.pid.store(0, Ordering::SeqCst);
        if let Ok(mut pending) = pending.lock() {
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("sidecar 进程已退出".to_string()));
            }
        }

        // T-378 刀 1：告诉渲染层「运行时没了」，terminal-store 据此把 pty 类 tab 全标死。
        //
        // 两个不发的情形：
        // - `shutting_down` —— 壳自己收的，不是异常。发了会让退出流程里冒出一串红点。
        // - 未曾 ready —— 首启就失败，渲染层那时也没有任何终端，报了只是噪音
        //   （与 S-191 的 `everConnected` 同一个口径）。
        if EVER_READY.load(Ordering::SeqCst) && !sidecar.shutting_down.load(Ordering::SeqCst) {
            notify_lifecycle("disconnected");
        }
    });
}

pub(super) fn dispatch_incoming(
    value: MpValue,
    pending: &Arc<Mutex<PendingMap>>,
    sidecar: &Arc<Sidecar>,
    worker: &Arc<Worker>,
) {
    let kind = mp_str(&value, "kind").unwrap_or_default();

    match kind.as_str() {
        "ready" => {
            sidecar.ready.store(true, Ordering::SeqCst);
            if let Some(pid) = mp_u64(&value, "pid") {
                sidecar.pid.store(pid, Ordering::SeqCst);
            }
            // T-378 刀 2：曾经 ready 过 ⇒ 这是新拉起来的一条命。
            // 渲染端接到 `reconnected` 会发一次 `terminal:list` 对账，
            // 把 host 已经不认识的 tab 标死 —— 否则幽灵选项卡会一直在。
            if EVER_READY.swap(true, Ordering::SeqCst) {
                notify_lifecycle("reconnected");
            }
        }
        "event" => {
            // sidecar 主动推的事件 —— 渠道收到消息、会话任务派发、取消，都走这里。
            //
            // **必须真转发给渲染层**，不能只落日志。上一版就是这样：事件到了这里
            // 记一行 `sidecar 事件: xxx` 就丢，表现是「渠道连上了、消息在 sidecar
            // 的日志里看得到、界面永远没反应」。而这条链上没有任何一处会报错，
            // 排查时只能靠读这段代码发现它根本没接。
            let name = mp_str(&value, "name").unwrap_or_default();
            if name.is_empty() {
                log_line("sidecar 事件缺 name，已丢弃");
                return;
            }
            let Some(app) = app_handle() else {
                // 只有极早期（窗口还没建）才会走到这里。丢事件可以接受，
                // 但必须留痕 —— 否则又是一条「静默不生效」。
                log_line(&format!("sidecar 事件 {name} 到达时壳尚未注入 AppHandle，已丢弃"));
                return;
            };
            let payload = mp_get(&value, "payload").cloned().unwrap_or(MpValue::Nil);
            let payload = crate::bridge::mp_to_json(&payload);
            crate::events::emit_to_renderer(&app, &name, payload);
        }
        "call" => {
            // sidecar 请壳转给 worker。这是步骤 1 的主链。
            let sidecar = sidecar.clone();
            let worker = worker.clone();
            tauri::async_runtime::spawn(async move {
                let Some(id) = mp_u64(&value, "id") else {
                    log_line("sidecar call 缺 id，无法回包");
                    return;
                };
                let method = mp_str(&value, "method").unwrap_or_default();
                if method.is_empty() {
                    let reply = encode_call_result(id, Err("sidecar call 缺 method".to_string()));
                    let _ = sidecar.write_frame(encode_map_value(reply).unwrap_or_default()).await;
                    return;
                }
                let params = mp_get(&value, "params").cloned().unwrap_or(MpValue::Nil);

                let result = match tokio::time::timeout(
                    FORWARD_TIMEOUT,
                    worker.request(&method, params, None),
                )
                .await
                {
                    Ok(inner) => inner,
                    Err(_) => Err(format!(
                        "转发到 worker 超时（{}s）: {method}",
                        FORWARD_TIMEOUT.as_secs()
                    )),
                };

                let reply = encode_call_result(id, result);
                match encode_map_value(reply) {
                    Ok(frame) => {
                        if let Err(error) = sidecar.write_frame(frame).await {
                            log_line(&format!("回 sidecar call-result 失败: {error}"));
                        }
                    }
                    Err(error) => log_line(&format!("编码 call-result 失败: {error}")),
                }
            });
        }
        "invoke-result" => {
            let Some(id) = mp_u64(&value, "id") else {
                log_line("sidecar invoke-result 缺 id，已丢弃");
                return;
            };
            let ok = mp_bool(&value, "ok").unwrap_or(false);
            let result = if ok {
                mp_get(&value, "result")
                    .cloned()
                    .ok_or_else(|| "回包 ok 但缺 result".to_string())
            } else {
                Err(mp_str(&value, "error").unwrap_or_else(|| "sidecar 未给错误详情".to_string()))
            };

            if let Ok(mut pending) = pending.lock() {
                if let Some(tx) = pending.remove(&id) {
                    let _ = tx.send(result);
                } else {
                    log_line(&format!("sidecar 回包 id={id} 没有等待者（可能已超时）"));
                }
            }
        }
        other => {
            log_line(&format!("sidecar 未知帧 kind={other}，已忽略"));
        }
    }
}
