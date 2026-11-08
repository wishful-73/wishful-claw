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

        // T-165（2026-11-08）：**显式**喂环境，不再靠「父进程设过、子进程自然继承」这个假设。
        //
        // 这个假设已经咬过一次：main.rs 只在 dev 分支 set_var，prod 分支没设，
        // 于是打包版 worker 回落到 ~/.wishful-claw（**正式库**），壳自己却在
        // ~/.wishful-claw-tauri —— 两边分叉，而且全程静默，只在 db/initialize 的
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

/// 轻量窥探帧顶层的 `event` 字段，不解整棵树（T-050）。
///
/// 返回 `(事件名, 原始字节)`。`agent/stream` 命中时上层直接转原始字节，
/// 省掉一整趟 `read_value` + `write_value`。
///
/// 为什么这里手写解析而不复用 `rmpv::decode`：`rmpv::decode::read_value` 不提供
/// 「跳过值」的游标 API，要拿某个键就得把整棵树建出来 —— 正是要避免的那件事。
/// 这里只需要读 map 头 + 逐个键（`event` 永远是短字符串），遇到不需要的值就跳。
fn peek_event_name(body: &[u8]) -> Option<(String, &[u8])> {
    let mut cursor = 0usize;

    // map 头
    let marker = *body.get(cursor)?;
    cursor += 1;
    let len = match marker {
        0x80..=0x8f => (marker & 0x0f) as usize,
        0xde => {
            // map16
            let hi = *body.get(cursor)? as usize;
            let lo = *body.get(cursor + 1)? as usize;
            cursor += 2;
            (hi << 8) | lo
        }
        _ => return None,
    };

    for _ in 0..len {
        // 键
        let (key, next) = read_str(body, cursor)?;
        cursor = next;

        if key == "event" {
            let (name, _) = read_str(body, cursor)?;
            // 拿到事件名就够，后面的值不用跳 —— 直接把整帧原样交出去。
            return Some((name, body));
        }

        // 其他键：跳过一个值
        cursor = skip_value(body, cursor)?;
    }

    None
}

/// 读一个 MessagePack 字符串，返回 `(内容, 下一个位置)`。
fn read_str(body: &[u8], cursor: usize) -> Option<(String, usize)> {
    let marker = *body.get(cursor)?;
    let (len, header) = match marker {
        0xa0..=0xbf => ((marker & 0x1f) as usize, 1),
        0xd9 => (*body.get(cursor + 1)? as usize, 2),
        0xda => {
            let hi = *body.get(cursor + 1)? as usize;
            let lo = *body.get(cursor + 2)? as usize;
            ((hi << 8) | lo, 3)
        }
        _ => return None,
    };
    let start = cursor + header;
    let bytes = body.get(start..start + len)?;
    Some((String::from_utf8_lossy(bytes).into_owned(), start + len))
}

/// 跳过一个 MessagePack 值，返回下一个位置。不建树、不复制内容。
fn skip_value(body: &[u8], cursor: usize) -> Option<usize> {
    let marker = *body.get(cursor)?;
    Some(match marker {
        // fixint / nil / bool
        0x00..=0x7f | 0xc0 | 0xc2 | 0xc3 | 0xe0..=0xff => cursor + 1,
        // fixstr
        0xa0..=0xbf => cursor + 1 + (marker & 0x1f) as usize,
        // fixarray / fixmap：递归跳
        0x90..=0x9f => {
            let mut pos = cursor + 1;
            for _ in 0..(marker & 0x0f) {
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0x80..=0x8f => {
            let mut pos = cursor + 1;
            for _ in 0..(marker & 0x0f) {
                pos = skip_value(body, pos)?;
                pos = skip_value(body, pos)?;
            }
            pos
        }
        // bin / str
        0xc4 => cursor + 2 + *body.get(cursor + 1)? as usize,
        0xc5 => cursor + 3 + u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize,
        0xc6 => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            cursor + 5 + n
        }
        0xd9 => cursor + 2 + *body.get(cursor + 1)? as usize,
        0xda => cursor + 3 + u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize,
        0xdb => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            cursor + 5 + n
        }
        // array / map 的 16 / 32 位长度
        0xdc => {
            let n = u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize;
            let mut pos = cursor + 3;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0xdd => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            let mut pos = cursor + 5;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0xde => {
            let n = u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize;
            let mut pos = cursor + 3;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0xdf => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            let mut pos = cursor + 5;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
                pos = skip_value(body, pos)?;
            }
            pos
        }
        // 定长整数 / 浮点
        0xcc | 0xd0 => cursor + 2,
        0xcd | 0xd1 => cursor + 3,
        0xce | 0xd2 | 0xca => cursor + 5,
        0xcf | 0xd3 | 0xcb => cursor + 9,
        // ext
        0xd4 => cursor + 3,
        0xd5 => cursor + 4,
        0xd6 => cursor + 6,
        0xd7 => cursor + 10,
        0xd8 => cursor + 18,
        0xc7 => cursor + 3 + *body.get(cursor + 1)? as usize,
        0xc8 => cursor + 4 + u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize,
        0xc9 => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            cursor + 6 + n
        }
        _ => return None,
    })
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

    // 开发：<repo>/src/runtime/WishfulClaw.Worker/bin/<Config>/<tfm>/
    // CARGO_MANIFEST_DIR = <repo>/src/tauri，往上两级才是仓库根。
    //
    // T-031（2026-11-05）：原来只找 Debug。Debug 是 JIT 托管进程，截图那类
    // 670KB~7MB 的 base64 全部直接进 LOH，而 LOH 回收后不压缩 —— 实测
    // `frag=767.4MB`、5 分钟涨到 2GB 且不回落。Release 至少能少一层无优化分配，
    // 所以先找 Release，找不到再回退 Debug（保持原开发流程不受影响）。
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf())?;
    for config in ["Release", "Debug"] {
        for tfm in ["net11.0", "net10.0", "net9.0", "net8.0"] {
            let candidate = repo_root
                .join("src")
                .join("runtime")
                .join("WishfulClaw.Worker")
                .join("bin")
                .join(config)
                .join(tfm)
                .join(exe_name);
            if candidate.exists() {
                return Some(candidate);
            }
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

/// worker 相关日志。走 `crate::log`，stdout 格式保持不变（`[shell][worker] ...`），
/// 同时落盘到 `logs/YYYY-MM-DD.log` —— 原来只有 stdout，关掉终端就一点痕迹都不剩。
pub fn log_line(message: &str) {
    crate::log::log_from("worker", message);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 用户定下的形状：`{ v, runId, sessionId, seq, events }`，`events` 里塞一个大 base64。
    fn stream_frame_payload() -> Value {
        let big = "A".repeat(64 * 1024); // 64 KB 级别的载荷，够验证「不复制」
        Value::Map(vec![
            (Value::from("v"), Value::from(1)),
            (Value::from("runId"), Value::from("run-1")),
            (Value::from("sessionId"), Value::from("s-1")),
            (Value::from("seq"), Value::from(42)),
            (
                Value::from("events"),
                Value::Array(vec![Value::Map(vec![
                    (Value::from("type"), Value::from("image_generated")),
                    (Value::from("data"), Value::from(big)),
                ])]),
            ),
        ])
    }

    fn encode(value: &Value) -> Vec<u8> {
        let mut bytes = Vec::new();
        rmpv::encode::write_value(&mut bytes, value).unwrap();
        bytes
    }

    #[test]
    fn peek_finds_agent_stream_event_name() {
        let mut frame = Value::Map(vec![
            (Value::from("event"), Value::from("agent/stream")),
            (Value::from("params"), Value::Nil),
        ]);
        if let Value::Map(ref mut entries) = frame {
            entries.push((Value::from("payload"), stream_frame_payload()));
        }

        let bytes = encode(&frame);
        let (name, raw) = peek_event_name(&bytes).expect("应当认出 event 字段");
        assert_eq!(name, "agent/stream");
        // 原样返回整帧，一个字节都不能少 —— 上层要靠它直接转发给渲染层。
        assert_eq!(raw.len(), bytes.len());
        assert_eq!(raw, &bytes[..]);
    }

    #[test]
    fn peek_handles_map16_and_long_strings() {
        // > 15 个键会走 map16 头（0xde）；事件名超过 31 字符走 str8（0xd9）。
        // 这两个分支都手写解码，必须真实覆盖一次。
        let long_name = "x".repeat(200);
        let mut entries = vec![(Value::from(long_name.clone()), Value::from(1))];
        for i in 0..20 {
            entries.push((Value::from(format!("k{i}")), Value::from(i as i64)));
        }
        entries.push((Value::from("event"), Value::from(long_name.clone())));

        let bytes = encode(&Value::Map(entries));
        let (name, _) = peek_event_name(&bytes).expect("map16 分支应当可用");
        assert_eq!(name, long_name);
    }

    #[test]
    fn peek_returns_none_for_non_event_frames() {
        // 响应帧没有 event 字段 —— 不能误判成事件。
        let bytes = encode(&Value::Map(vec![
            (Value::from("id"), Value::from(7)),
            (Value::from("result"), Value::Map(vec![])),
        ]));
        assert!(peek_event_name(&bytes).is_none());
    }

    #[test]
    fn peek_does_not_panic_on_truncated_input() {
        // 截断的帧必须安静地返回 None，绝不能 panic —— 这条路径在处理每一条
        // worker 帧，挂掉就是整个壳失联。
        let full = encode(&Value::Map(vec![(Value::from("event"), Value::from("agent/stream"))]));
        for cut in 0..full.len() {
            let _ = peek_event_name(&full[..cut]);
        }
    }

    #[test]
    fn skip_value_walks_every_container_kind() {
        // `skip_value` 是手写解析，任何一个 marker 算错都会让游标错位。
        // 这里把几种主要容器各跳一遍，并用「跳到末尾」当判据。
        let values = vec![
            Value::from("short"),
            Value::from("x".repeat(40)),
            Value::from(1),
            Value::from(-1),
            Value::from(i64::MAX),
            Value::from(1.5),
            Value::Boolean(true),
            Value::Nil,
            Value::Binary(vec![0u8; 300]),
            Value::Array(vec![Value::from(1), Value::from("two")]),
            Value::Map(vec![(Value::from("a"), Value::from(1))]),
        ];

        for value in values {
            let bytes = encode(&value);
            let next = skip_value(&bytes, 0).expect("应当能跳过");
            assert_eq!(next, bytes.len(), "跳过后应正好落在值末尾: {value:?}");
        }
    }

    #[test]
    fn skip_value_is_zero_copy_for_large_payloads() {
        // 核心承诺：跳过大载荷时不复制内容。这里用 rmpv 的 ext 之外最坏的情况
        // —— 一个 512 KB 的 bin —— 验证返回值只是游标前进，不是新 Vec。
        let payload = Value::Binary(vec![7u8; 512 * 1024]);
        let bytes = encode(&payload);
        let next = skip_value(&bytes, 0).expect("应当能跳过");
        assert_eq!(next, bytes.len());
    }
}
