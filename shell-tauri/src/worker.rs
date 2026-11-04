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
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rmpv::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

const FRAME_HEADER_BYTES: usize = 4;
const MAX_FRAME_BYTES: usize = 256 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(180);

/// 等响应的一方：读线程解出回包就 send 唤醒。
type PendingMap = HashMap<u64, tokio::sync::oneshot::Sender<Result<Value, String>>>;

/// 事件回调：worker 主动推上来的帧（`agent/stream` 等）走这里。
///
/// 第二个参数是**整帧**而不是 `params`：`agent/stream` 的字段（v/runId/sessionId/
/// seq/events）直接躺在帧顶层、没有 `params` 包裹，只取 params 会把正文丢干净。
pub type EventSink = Arc<dyn Fn(String, Value) + Send + Sync>;

pub struct Worker {
    /// 写半必须串起来：帧是变长、多线程并发写会撕裂字节流。
    writer: tokio::sync::Mutex<WriteHalf<NamedPipeClient>>,
    pending: Arc<Mutex<PendingMap>>,
    next_id: AtomicU64,
    /// 活着就行 —— 不主动 kill，Drop 时由 `Child` 的默认行为收尾。
    _child: Mutex<Child>,
    pub endpoint: String,
}

impl Worker {
    /// 启动 worker 并连上 pipe。`event_sink` 会被读任务长期调用。
    pub fn start(event_sink: EventSink) -> Result<Arc<Self>, String> {
        let worker_path = resolve_worker_path()
            .ok_or_else(|| "找不到 WishfulClaw.Worker.exe（可用 WISHFUL_CLAW_WORKER_PATH 覆盖）".to_string())?;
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

        // 数据目录 / 项目目录 / 日志级别由 main.rs 设进本进程环境，这里靠继承带过去
        // —— 与 Electron 侧把变量塞进 spawn env 等价，C# 一个字不用改。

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
}

fn dispatch(body: Vec<u8>, pending: &Arc<Mutex<PendingMap>>, sink: &EventSink) {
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
        sink(event, value);
    }
}

// ───────────────────────────── 环境探测 ─────────────────────────────

fn resolve_worker_path() -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("WISHFUL_CLAW_WORKER_PATH") {
        let pb = PathBuf::from(override_path.trim());
        if pb.exists() {
            return Some(pb);
        }
    }

    let exe_name = if cfg!(windows) { "WishfulClaw.Worker.exe" } else { "WishfulClaw.Worker" };

    // 生产：exe 同级 / resources/worker
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [dir.join("worker").join(exe_name), dir.join(exe_name)] {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }

    // 开发：<repo>/src/runtime/WishfulClaw.Worker/bin/Debug/net11.0/
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.to_path_buf())?;
    for tfm in ["net11.0", "net10.0", "net9.0", "net8.0"] {
        let candidate = repo_root
            .join("src")
            .join("runtime")
            .join("WishfulClaw.Worker")
            .join("bin")
            .join("Debug")
            .join(tfm)
            .join(exe_name);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

fn create_endpoint() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let suffix = format!("{:x}{:x}", nanos, std::process::id());
    if cfg!(windows) {
        format!(r"\\.\pipe\wishful-claw-{suffix}")
    } else {
        format!("/tmp/wishful-claw-{suffix}.sock")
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

pub fn log_line(message: &str) {
    println!("[shell][worker] {message}");
    let _ = std::io::stdout().flush();
}
