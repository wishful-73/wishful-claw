// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。`Worker` impl（约 123 行连接管理）、MessagePack 流解析（`skip_value` / `peek_event_name`，约 156 行）、`dispatch`（在途请求与应答配对）、`resolve_worker_path`。
// 拆分方向：`worker/stream.rs`（skip_value / peek_event_name，纯字节处理）、`worker/pending.rs`（在途表）、`worker/locate.rs`（找可执行），本文件只留连接与读写循环。
// 未拆原因：流解析直接操作读循环的缓冲区偏移，先把它抽成无状态函数才能搬。
//! C# worker 的 named pipe 客户端。
//!
//! 协议照抄 Electron 主进程 `src/main/lib/native-worker.ts`，**不做任何改动** ——
//! C# 侧的 worker 一个字不用改，Rust 壳只是换了个前端去连同一根管子。
//!
//! ```text
//! 帧   = [4 字节大端 u32 长度][MessagePack payload]
//! 请求 = { id: u64, method: string, params: map }
//! 响应 = { id: u64, result: any }  或  { id: u64, error: string }
//! 事件 = { event: string, params: any }
//! 端点 = \\.\pipe\wishful-claw-<pid>-<唯一串>，通过 `--ipc <endpoint>` 传给孩子进程
//! ```
//!
//! ## 为什么用 tokio 异步管道，而不是 `std::fs::File` + `try_clone`
//!
//! 第一版是同步写法：`OpenOptions::open` 拿一个句柄、`try_clone` 分给写线程，
//! 读线程独立线程阻塞读。**结果是所有 worker 请求静默挂死，一个错误都不报**：
//!
//! - Windows 对**同步句柄的 I/O 在同一个 FILE_OBJECT 上串行化**，`try_clone` 得到的
//!   两个句柄共享同一个 FILE_OBJECT；
//! - 读线程卡在 `ReadFile` 等数据时，写线程的 `WriteFile` 直接被挡死；
//! - 于是 worker 一个字节都收不到、Rust 也永远等不到回包 —— 观感就是「界面正常、
//!   本地 channel 秒回、凡是走 worker 的一律卡住」。
//!
//! 换成 tokio 的 `NamedPipeClient` 之后读写走重叠 I/O，同一句柄全双工并发，问题消失。

use std::collections::HashMap;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rmpv::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

const FRAME_HEADER_BYTES: usize = 4;
const MAX_FRAME_BYTES: usize = 256 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(180);

mod locate;
mod stream;

use locate::{create_endpoint, resolve_worker_path};
use stream::peek_event_name;


/// 等响应的一方：读线程解出回包就 send 唤醒。
type PendingMap = HashMap<u64, tokio::sync::oneshot::Sender<Result<Value, String>>>;

/// 事件回调：worker 主动推上来的帧（`agent/stream` 等）走这里。
///
/// 第二个参数是**整帧**而不是 `params`：`agent/stream` 的字段（v/runId/sessionId/
/// seq/events）直接躺在帧顶层、没有 `params` 包裹，只取 params 会把正文丢干净。
///
/// 第三个参数是**该帧的原始 MessagePack 字节**（T-050）。
///
/// 为什么要把原始字节也递出去：`agent/stream` 是唯一一个「收到就原样转发」的事件，
/// 而它的帧可以到十几 MB（会话里有历史截图时）。没有这份原始字节，上层只能把
/// 解好的 `rmpv::Value` **再编码一遍**才能拿到字节 —— 对每一条流式事件都白做一次
/// 全量编码。有了它，`agent/stream` 这条热路径变成零重编码。
pub type EventSink = Arc<dyn Fn(String, Value, &[u8]) + Send + Sync>;

pub struct Worker {
    /// 写半必须串起来：帧是变长、多线程并发写会撕裂字节流。
    writer: tokio::sync::Mutex<WriteHalf<NamedPipeClient>>,
    pending: Arc<Mutex<PendingMap>>,
    next_id: AtomicU64,
    /// 活着就行 —— 不主动 kill，Drop 时由 `Child` 的默认行为收尾。
    _child: Mutex<Child>,
    /// 本次会话的 pipe 端点名（`\\.\pipe\wishful-claw-<pid>-<串>`）。
    ///
    /// 没有 getter 就是死字段。留着它是因为排查「worker 连不上 / 连错实例」时，
    /// 唯一能定位的就是这条字符串——机器上同时跑 Electron 版和 Tauri 版时，
    /// 两个 worker 的 pipe 名不同，日志里没有它就分不清谁连了谁。
    pub endpoint: String,
}

impl Worker {
    /// 当前连接的 pipe 端点名。用于诊断日志与错误文案。
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// 启动 worker 并连上 pipe。`event_sink` 会被读任务长期调用。
    pub fn start(event_sink: EventSink) -> Result<Arc<Self>, String> {
        let worker_path = resolve_worker_path().ok_or_else(|| {
            format!(
                "找不到 {}（可用 WISHFUL_CLAW_WORKER_PATH 覆盖）",
                crate::brand::WORKER_EXE_NAME
            )
        })?;
        let endpoint = create_endpoint();

        log_line(&format!("spawning worker: {} --ipc {}", worker_path.display(), endpoint));

        let mut cmd = Command::new(&worker_path);
        cmd.arg("--ipc")
            .arg(&endpoint)
            .current_dir(worker_path.parent().unwrap_or_else(|| std::path::Path::new(".")))
            // stdio 与 Electron 侧一致：stdin/stdout 丢掉，stderr 保留给日志
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());

        // T-165（2026-11-08）：**显式**喂环境，不再靠「父进程设过、子进程自然继承」这个假设。
        //
        // 这个假设已经咬过一次：main.rs 只在 dev 分支 set_var，prod 分支没设，
        // 于是打包版 worker 回落到 ~/.wishful-claw（**正式库**），壳自己却在
        // ~/.wishful-work —— 两边分叉，而且全程静默，只在 db/initialize 的
        // 返回值里露出一句看不懂的 TypeInitialization_Type_NoTypeAvailable。
        //
        // 现在从本进程环境读回来再显式 env 一次：值仍来自 main.rs 的统一结算点，
        // 但「worker 到底拿到了什么」在这一行是一目了然的，不用跨文件推断。
        // 缺了就记一条 —— 宁可日志吵，也不要静默落到别的库上。
        for key in [
            "WISHFULCLAW_DATA_DIR",
            "WISHFULCLAW_PROJECT_DIR",
            "WISHFULCLAW_INSTANCE_KIND",
        ] {
            match std::env::var(key) {
                Ok(value) => {
                    cmd.env(key, &value);
                }
                Err(_) => log_line(&format!(
                    "[worker] 环境缺失 {key} —— worker 会回落到 C# 默认目录，可能与壳分叉"
                )),
            }
        }

        let child = cmd
            .spawn()
            .map_err(|e| format!("启动 worker 失败: {e}"))?;

        // setup() 是同步上下文，这里借 Tauri 的 runtime 把异步连接跑完。
        let client = tauri::async_runtime::block_on(connect(&endpoint))?;
        let (reader, writer) = tokio::io::split(client);

        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        // ── 读任务：切帧 → 响应唤醒 pending / 事件交给 sink ──
        let pending_for_reader = Arc::clone(&pending);
        let sink_for_reader = Arc::clone(&event_sink);
        tauri::async_runtime::spawn(async move {
            read_loop(reader, pending_for_reader, sink_for_reader).await;
        });

        log_line("worker pipe 已连接");

        Ok(Arc::new(Self {
            writer: tokio::sync::Mutex::new(writer),
            pending,
            next_id: AtomicU64::new(1),
            _child: Mutex::new(child),
            endpoint,
        }))
    }

    /// 发一个请求并等响应。`params` 必须是 MessagePack 的 Map（worker 侧按对象解析）。
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = tokio::sync::oneshot::channel();

        {
            let mut pending = self.pending.lock().map_err(|_| "pending 表被毒化".to_string())?;
            pending.insert(id, tx);
        }

        let frame = encode_request(id, method, params)?;
        {
            let mut writer = self.writer.lock().await;
            if let Err(e) = writer.write_all(&frame).await {
                if let Ok(mut p) = self.pending.lock() {
                    p.remove(&id);
                }
                return Err(format!("写 pipe 失败: {e}"));
            }
            if let Err(e) = writer.flush().await {
                if let Ok(mut p) = self.pending.lock() {
                    p.remove(&id);
                }
                return Err(format!("flush pipe 失败: {e}"));
            }
        }

        match tokio::time::timeout(timeout.unwrap_or(DEFAULT_TIMEOUT), rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("worker 通道断开: {method}")),
            Err(_) => {
                if let Ok(mut p) = self.pending.lock() {
                    p.remove(&id);
                }
                Err(format!("worker 请求超时: {method}"))
            }
        }
    }
}

// ───────────────────────────── 帧编解码 ─────────────────────────────

fn encode_request(id: u64, method: &str, params: Value) -> Result<Vec<u8>, String> {
    let value = Value::Map(vec![
        (Value::from("id"), Value::from(id)),
        (Value::from("method"), Value::from(method)),
        (Value::from("params"), params),
    ]);
    let mut body = Vec::new();
    rmpv::encode::write_value(&mut body, &value).map_err(|e| format!("MessagePack 编码失败: {e}"))?;
    Ok(frame(body))
}

fn frame(body: Vec<u8>) -> Vec<u8> {
    let len = body.len() as u32;
    let mut out = Vec::with_capacity(FRAME_HEADER_BYTES + body.len());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&body);
    out
}

async fn read_loop(
    mut reader: ReadHalf<NamedPipeClient>,
    pending: Arc<Mutex<PendingMap>>,
    sink: EventSink,
) {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    loop {
        // 头 4 字节
        if let Err(e) = reader.read_exact(&mut header).await {
            log_line(&format!("pipe 读头结束: {e}"));
            break;
        }
        let len = u32::from_be_bytes(header) as usize;
        if len == 0 || len > MAX_FRAME_BYTES {
            log_line(&format!("帧长度异常({len})，断开"));
            break;
        }
        let mut body = vec![0u8; len];
        if let Err(e) = reader.read_exact(&mut body).await {
            log_line(&format!("pipe 读体结束: {e}"));
            break;
        }
        dispatch(body, &pending, &sink);
    }

    // 循环退出 = worker 那头没了（进程崩、管道被关、帧长度异常）。
    notify_disconnected(&pending, &sink);
}

/// worker 断连后的收尾：唤醒在途请求 + 广播 `sidecar:lifecycle`。
///
/// ## 为什么两件事都必须做
///
/// **① 在途请求不唤醒，界面就会「点什么都没反应，三分钟后一起报错」。**
/// `request()` 只靠 `oneshot` 或自身超时叫醒，而 `DEFAULT_TIMEOUT` 是 180 秒。
/// 读循环一断，那些 `tx` 就再也没人会 send —— 每条请求都得自己耗满超时。
///
/// **② 不广播 `sidecar:lifecycle`，右侧的 spinner 会永远转下去。**
/// 渲染端 `App.tsx` 收到 `disconnected` 才会调 `abortOrphanedSubAgents()`
/// 把还挂着「工作中」的子 agent 收敛为 aborted（主仓 S-191 的口径）。
///
/// 而这条路在本仓**此前从来没通过**：`events.rs` 的 `MESSAGEPACK_EVENTS`
/// 名单里有 `sidecar:lifecycle`，渲染层两处都在订阅，壳侧却**没有任何一处
/// emit 过它**（`git grep 'sidecar:lifecycle' -- src/tauri/src` 只命中名单
/// 本身和渠道注释）。名单里挂着但没有发送方，比没列进去更坏 ——
/// 它让人以为这条链是通的。
///
/// 走 `sink` 而不是直接 `app.emit`：命名规则（`:msgpack` 后缀）和
/// `{__mpBin}` 包装都在 `boot_worker` 的 sink 里，绕过去等于再实现一遍，
/// 迟早会漏掉一处。
fn notify_disconnected(pending: &Arc<Mutex<PendingMap>>, sink: &EventSink) {
    let waiting: Vec<_> = match pending.lock() {
        Ok(mut p) => p.drain().map(|(_, tx)| tx).collect(),
        // 表被毒化说明之前有线程 panic 在锁里。此时没人还指望被唤醒，
        // 记一条日志就够，不要在这里再 panic 一次。
        Err(_) => {
            log_line("pending 表已毒化，在途请求无法唤醒");
            Vec::new()
        }
    };
    let count = waiting.len();
    for tx in waiting {
        let _ = tx.send(Err("worker 通道断开".to_string()));
    }

    let payload = Value::Map(vec![(
        Value::from("params"),
        Value::Map(vec![(Value::from("state"), Value::from("disconnected"))]),
    )]);
    sink("sidecar/lifecycle".to_string(), payload, &[]);

    log_line(&format!(
        "worker 断连：在途请求 {count} 条已失败，已广播 sidecar:lifecycle=disconnected"
    ));
}

fn dispatch(body: Vec<u8>, pending: &Arc<Mutex<PendingMap>>, sink: &EventSink) {
    // T-050：`agent/stream` 要把整帧原样转发给渲染层，先在这里判掉，
    // 走「解析出 event 名 → 直接交原始字节」的快路径**不建 rmpv 树**。
    //
    // 为什么值得为它单独开一条：这帧可以到十几 MB（会话里攒了截图时）。
    // 走通用路径要先 `read_value` 建一棵完整的 Value 树（每个 base64 字符串
    // 再复制一份），上层再 `write_value` 编码回去 —— 一整趟解码 + 一整趟编码
    // 全是为了拿回「本来就在手上的字节」。
    if let Some((event_name, raw)) = peek_event_name(&body) {
        if event_name == "agent/stream" {
            sink(event_name, Value::Nil, raw);
            return;
        }
    }

    let value = match rmpv::decode::read_value(&mut body.as_slice()) {
        Ok(v) => v,
        Err(e) => {
            log_line(&format!("MessagePack 解码失败: {e}"));
            return;
        }
    };
    let Value::Map(entries) = &value else {
        return;
    };

    let mut id: Option<u64> = None;
    let mut event: Option<String> = None;
    let mut result: Option<Value> = None;
    let mut error: Option<String> = None;

    for (k, v) in entries {
        let key = k.as_str().unwrap_or_default();
        match key {
            "id" => id = v.as_u64(),
            "event" => event = v.as_str().map(|s| s.to_string()),
            "result" => result = Some(v.clone()),
            "error" => {
                error = match v {
                    Value::String(s) => s.as_str().map(|x| x.to_string()),
                    Value::Nil => None,
                    other => Some(format!("{other:?}")),
                }
            }
            _ => {}
        }
    }

    // 响应：唤醒等待方
    if let Some(id) = id {
        if let Some(tx) = pending.lock().ok().and_then(|mut p| p.remove(&id)) {
            let out = match error {
                Some(msg) => Err(msg),
                None => Ok(result.unwrap_or(Value::Nil)),
            };
            let _ = tx.send(out);
            return;
        }
    }

    // 事件：推给上层。整帧交出去，由 sink 决定怎么取（见 EventSink 注释）。
    if let Some(event) = event {
        sink(event, value, &body);
    }
}

/// 连 pipe。worker 刚 spawn 时服务端可能还没监听，这里最多重试 20s。
async fn connect(endpoint: &str) -> Result<NamedPipeClient, String> {
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    let mut last_error = String::new();
    while Instant::now() < deadline {
        match ClientOptions::new().open(endpoint) {
            Ok(client) => return Ok(client),
            Err(e) => {
                last_error = e.to_string();
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
        }
    }
    Err(format!("连接 worker pipe 超时（{CONNECT_TIMEOUT:?}）: {last_error}"))
}

/// worker 相关日志。走 `crate::log`，stdout 格式保持不变（`[shell][worker] ...`），
/// 同时落盘到 `logs/YYYY-MM-DD.log` —— 原来只有 stdout，关掉终端就一点痕迹都不剩。
pub fn log_line(message: &str) {
    crate::log::log_from("worker", message);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 收下来的事件：(事件名, params.state)。
    type Seen = Arc<Mutex<Vec<(String, String)>>>;

    fn recording_sink() -> (EventSink, Seen) {
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let seen_for_sink = Arc::clone(&seen);
        let sink: EventSink = Arc::new(move |event: String, frame: Value, _raw: &[u8]| {
            // 只关心 `params.state`，其它事件不参与断言。
            let state = match &frame {
                Value::Map(entries) => entries
                    .iter()
                    .find(|(k, _)| k.as_str() == Some("params"))
                    .and_then(|(_, params)| match params {
                        Value::Map(p) => p
                            .iter()
                            .find(|(k, _)| k.as_str() == Some("state"))
                            .and_then(|(_, v)| v.as_str().map(|s| s.to_string())),
                        _ => None,
                    })
                    .unwrap_or_default(),
                _ => String::new(),
            };
            if let Ok(mut list) = seen_for_sink.lock() {
                list.push((event, state));
            }
        });
        (sink, seen)
    }

    /// **断连必须广播 `sidecar:lifecycle=disconnected`。**
    ///
    /// 这条链在本仓曾经是断的：`events.rs` 的白名单里有这个事件，渲染层
    /// `App.tsx` / `agent-bridge.ts` 两处都在订阅，壳侧却一处都没发过。
    /// 后果是 worker 一断，右侧面板的子 agent 卡片永远停在「工作中」。
    ///
    /// 判据不能只测「函数没 panic」—— 名字写错、state 写错都会「成功返回但没人认」。
    #[test]
    fn disconnect_broadcasts_lifecycle_event() {
        let (sink, seen) = recording_sink();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        notify_disconnected(&pending, &sink);

        let list = seen.lock().expect("seen 不该被毒化").clone();
        assert_eq!(list.len(), 1, "断连只该广播一条事件，实际 {list:?}");
        assert_eq!(
            list[0].0, "sidecar/lifecycle",
            "事件名必须是 worker 侧的 `/` 形式，交给 sink 后才会变成 `sidecar:lifecycle:msgpack`"
        );
        assert_eq!(
            list[0].1, "disconnected",
            "state 必须是 disconnected —— 渲染端只认这个字面量"
        );
    }

    /// **断连必须唤醒所有在途请求，否则每条都要空耗 180 秒超时。**
    ///
    /// `request()` 的默认超时是 `DEFAULT_TIMEOUT`（180 秒）。读循环一断，
    /// 挂在 `PendingMap` 里的 `tx` 再也没人会 send —— 用户看到的是
    /// 「点什么都没反应，三分钟之后一起报错」。主仓 `closeWorker()`
    /// 干的就是这件事（`for (const pending of this.pending.values()) reject`）。
    #[test]
    fn disconnect_fails_all_in_flight_requests() {
        let (sink, _seen) = recording_sink();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        let mut receivers = Vec::new();
        {
            let mut map = pending.lock().expect("pending 不该被毒化");
            for id in 1..=3u64 {
                let (tx, rx) = tokio::sync::oneshot::channel();
                map.insert(id, tx);
                receivers.push(rx);
            }
        }

        notify_disconnected(&pending, &sink);

        assert!(
            pending.lock().expect("pending 不该被毒化").is_empty(),
            "在途表必须清空，否则泄漏的 tx 会一直占着内存"
        );
        for (i, rx) in receivers.into_iter().enumerate() {
            // `blocking_recv` 返回 `Result<Result<Value, String>, RecvError>`：
            // 外层是「通道还在不在」，内层才是我们发过去的 `Err("worker 通道断开")`。
            let got = rx.blocking_recv();
            assert!(
                matches!(got, Ok(Err(_))),
                "第 {} 条在途请求必须被唤醒成 Err，实际 {got:?}",
                i + 1
            );
        }
    }

    /// 断连时表本来就是空的，也必须广播 —— 壳空闲时 worker 崩掉同样要让界面知道。
    #[test]
    fn disconnect_broadcasts_even_with_no_in_flight() {
        let (sink, seen) = recording_sink();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        notify_disconnected(&pending, &sink);

        assert_eq!(
            seen.lock().expect("seen 不该被毒化").len(),
            1,
            "没有在途请求不代表界面不需要知道 worker 断了"
        );
    }
}

