//! 渠道运行时 sidecar 的宿主 + worker 转发桥（T-150 步骤 1）。
//!
//! ## 为什么需要 sidecar
//!
//! 渠道运行时（`src/main/channels/`，46 文件 7378 行）是 Node 写的：
//! 飞书/微信/钉钉的 SDK、WebSocket 长连接、扫码登录全在那边。
//! 用 Rust 重写不现实（三个第三方 SDK 只有 JS 版），所以保留 Node 进程，壳 fork 它。
//!
//! ## 为什么不能直连 worker（踩过的坑，别重试）
//!
//! 第一版让 sidecar 自己开命名管道连 worker，**实测 ETIMEDOUT**。根因在
//! `LocalIpcWorkerServer.cs`：
//!
//! ```text
//! maxNumberOfServerInstances: 1   // :62  只允许一个连接，壳已经占着了
//! if (sawTraffic) { ... return; } // :89  客户端一断，worker 就退出
//! ```
//!
//! 第二条更致命：就算抢到连接，sidecar 一重启就把 worker 带崩。
//! **⇒ sidecar 的 worker 请求必须经壳转发**（就是本模块的 `kind:"call"` 那一路）。
//!
//! ## 协议（stdio 帧，与 worker 管道同构）
//!
//! ```text
//! 帧 = [4 字节大端 u32 长度][MessagePack payload]
//!
//! 握手  壳 → sidecar    { kind: "hello", token }
//!        sidecar → 壳    { kind: "ready", pid }
//!
//! 壳请 sidecar 干活（如 plugin:start）
//!        壳 → sidecar    { kind: "invoke", id, method, params }
//!        sidecar → 壳    { kind: "invoke-result", id, ok, result | error }
//!
//! sidecar 请壳转给 worker（读配置 / 写库 / 取会话）
//!        sidecar → 壳    { kind: "call", id, method, params }
//!        壳 → sidecar    { kind: "call-result", id, ok, result | error }
//!
//! sidecar 主动推事件（收到消息等，不过 worker）
//!        sidecar → 壳    { kind: "event", name, payload }
//! ```
//!
//! **两个方向的请求各有独立的 kind**，不共用 id 空间也不共用回包形态 ——
//! 一个字段搞混就会把「sidecar 问 worker 要数据」当成「壳调 sidecar 的结果」，
//! 表现为回包串台、await 永不返回。
//!
//! 为什么用 stdio 而不是命名管道：子进程的 stdin/stdout 天生独占、不需要命名协商、
//! 也不会和 worker 那条管道撞名。代价是 **sidecar 的 `console.log` 必须走 stderr**，
//! 一次误写 stdout 就能让帧头错位、之后所有回包都解不出来。
//!
//! ## 现在做到哪
//!
//! 桥本身（启动 / 握手 / 双向转发 / 崩溃检测 / 退出清理）。
//! 渠道运行时本体属于步骤 3；但桥必须先在，否则步骤 2/3 都是猜。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::oneshot;

use crate::worker::{log_line, Worker};

const FRAME_HEADER_BYTES: usize = 4;
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// 当前时刻的毫秒数（from UNIX_EPOCH），供空闲回收判时用（T-191）。
///
/// 拿不到系统时间时返回 `0` —— 调用方把 `0` 解释成「从未使用」，
/// 效果是「本轮判为不急」，不会误杀进程。
fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `sidecar/channels` 的回包里有没有 `status == "running"` 的渠道（T-191）。
///
/// 回包形状（`runtime.mjs:602`）：`[{ id, type, name, enabled, status }]`。
/// 状态取值只有 `running | stopped | error`（`channel-manager.ts:104`）。
/// 只认 `running`：`error` 是启动失败，不持连接。
fn channels_have_running(result: &MpValue) -> bool {
    let Some(items) = result.as_array() else {
        return false;
    };
    items.iter().any(|item| {
        let Some(fields) = item.as_map() else {
            return false;
        };
        fields.iter().any(|(key, value)| {
            key.as_str() == Some("status") && value.as_str() == Some("running")
        })
    })
}

// ───────────────────────── 壳句柄 ─────────────────────────

/// 壳的 `AppHandle`。
///
/// `dispatch_incoming` 要把 sidecar 推的事件转成 Tauri 事件发给渲染层，但它跑在
/// stdout 读循环里 —— 那条循环只管进程 IO，拿不到 `AppHandle`（`start()` 的签名
/// 里也没有，它只收 `worker`）。
///
/// 不为此改一长串签名：`Slot::ensure` → `start` → `spawn_stdout_loop` →
/// `dispatch_incoming` 每一层都要多带一个参数，而且 `channel.rs` 那四个
/// `runtime_*` 调用点也得跟着改。用一次性的全局存下来，在 `main.rs` setup 阶段
/// 注入 —— 应用生命周期内只有一个壳，这个前提是成立的。
static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// 由 `main.rs` 在窗口创建后调用一次。重复调用无副作用。
pub fn attach_app(app: tauri::AppHandle) {
    if APP.set(app).is_err() {
        log_line("AppHandle 已注入过，忽略重复调用");
    }
}

fn app_handle() -> Option<tauri::AppHandle> {
    APP.get().cloned()
}

/// 壳调用 sidecar 的上限。最慢的是扫码登录（等人掏手机扫），
/// 给 5 分钟；再慢就是卡死，不该无限等。
const INVOKE_TIMEOUT: Duration = Duration::from_secs(300);

/// sidecar 请求转发给 worker 的上限。worker 自己也有一层超时（默认 180s），
/// 这里略宽一点点，让 worker 的超时先触发（那样能拿到 worker 的具体错误文案）。
const FORWARD_TIMEOUT: Duration = Duration::from_secs(200);

/// 握手超时。Node 冷启到能应答通常 300ms 内，给 15s 是给首次 `require` 一堆 SDK 留余量。
const READY_TIMEOUT: Duration = Duration::from_secs(15);

/// 等回包的一方。key 是壳自己生成的 id。
type PendingMap = HashMap<u64, oneshot::Sender<Result<MpValue, String>>>;

/// sidecar 进程句柄 + 通信状态。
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

// ───────────────────────────── 帧编解码 ─────────────────────────────

fn frame(body: Vec<u8>) -> Result<Vec<u8>, String> {
    if body.len() > MAX_FRAME_BYTES {
        return Err(format!(
            "sidecar 帧过大：{} 字节（上限 {}）",
            body.len(),
            MAX_FRAME_BYTES
        ));
    }
    let len = body.len() as u32;
    let mut out = Vec::with_capacity(FRAME_HEADER_BYTES + body.len());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

fn encode_map_value(value: MpValue) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    rmpv::encode::write_value(&mut body, &value).map_err(|e| format!("MessagePack 编码失败: {e}"))?;
    frame(body)
}

fn encode_hello(token: &str) -> Result<Vec<u8>, String> {
    encode_map_value(MpValue::Map(vec![
        (MpValue::from("kind"), MpValue::from("hello")),
        (MpValue::from("token"), MpValue::from(token)),
    ]))
}

fn encode_invoke(id: u64, method: &str, params: MpValue) -> Result<Vec<u8>, String> {
    encode_map_value(MpValue::Map(vec![
        (MpValue::from("kind"), MpValue::from("invoke")),
        (MpValue::from("id"), MpValue::from(id)),
        (MpValue::from("method"), MpValue::from(method)),
        (MpValue::from("params"), params),
    ]))
}

/// 回 sidecar 的 `call-result`。`result` 为 `Err` 时带 error 字段。
fn encode_call_result(id: u64, result: Result<MpValue, String>) -> MpValue {
    let mut entries = vec![
        (MpValue::from("kind"), MpValue::from("call-result")),
        (MpValue::from("id"), MpValue::from(id)),
    ];
    match result {
        Ok(value) => {
            entries.push((MpValue::from("ok"), MpValue::from(true)));
            entries.push((MpValue::from("result"), value));
        }
        Err(error) => {
            entries.push((MpValue::from("ok"), MpValue::from(false)));
            entries.push((MpValue::from("error"), MpValue::from(error)));
        }
    }
    MpValue::Map(entries)
}

fn mp_get<'a>(value: &'a MpValue, key: &str) -> Option<&'a MpValue> {
    let MpValue::Map(entries) = value else {
        return None;
    };
    entries
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)
}

fn mp_str(value: &MpValue, key: &str) -> Option<String> {
    mp_get(value, key).and_then(|v| v.as_str()).map(str::to_string)
}

fn mp_u64(value: &MpValue, key: &str) -> Option<u64> {
    mp_get(value, key).and_then(|v| v.as_u64())
}

fn mp_bool(value: &MpValue, key: &str) -> Option<bool> {
    mp_get(value, key).and_then(|v| v.as_bool())
}

/// 读一帧。`Ok(None)` 表示对端正常关闭（EOF）。
async fn read_frame<R: AsyncReadExt + Unpin>(reader: &mut R) -> Result<Option<MpValue>, String> {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(format!("读 sidecar 帧头失败: {error}")),
    }

    let len = u32::from_be_bytes(header) as usize;
    if len == 0 {
        return Err("sidecar 帧长度为 0".to_string());
    }
    if len > MAX_FRAME_BYTES {
        return Err(format!("sidecar 帧过大：{len} 字节"));
    }

    let mut body = vec![0u8; len];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|e| format!("读 sidecar 帧体失败（{len} 字节）: {e}"))?;

    rmpv::decode::read_value(&mut &body[..])
        .map(Some)
        .map_err(|e| format!("MessagePack 解码失败: {e}"))
}

// ───────────────────────────── 入口解析 ─────────────────────────────

/// 解析 sidecar 入口脚本。
///
/// 查找顺序：
/// 1. `WISHFUL_CLAW_SIDECAR_ENTRY`（诊断 / 反向验证用）
/// 2. 源码树 `src/sidecar/dist/runtime.mjs`（dev，构建产物）
/// 3. 可执行文件旁边 `<exe>/sidecar/runtime.mjs`（装机版）
/// 4. 源码树 `skeleton.mjs` —— 步骤 1 的协议骨架，**只在真运行时缺失时兜底**
///
/// **真运行时优先**（T-157 改）。此前默认是骨架，理由是「步骤 3 真机验收没过」；
/// 现在 `plugin:exec`（T-154）、收消息回流（T-155）、飞书扫码绑定（T-156）
/// 都在 `runtime.mjs` 里且已实测通 —— 继续默认骨架等于「能配置不能启动」，
/// 渠道永远不可用。要退回诊断基线就显式设 `WISHFUL_CLAW_SIDECAR_ENTRY=skeleton.mjs`。
///
/// **源码树必须排在 exe 旁边之前**（这条踩过）：Tauri 构建时会把
/// `bundle.resources` 拷进 `target/{debug,release}/sidecar/`，于是 dev 壳的
/// `exe.parent()/sidecar/` 里躺着一份**过期快照**。名字表把 exe 段排前面时，
/// 症状是「`dev:tauri` 里明明重建了 dist，壳跑的还是旧代码，新方法一个都没注册」。
/// 装机版上 `CARGO_MANIFEST_DIR` 指向构建机路径、`is_file()` 为假，自然落到 exe 段。
///
/// **dev 段只认 `dist/`**：`src/sidecar/runtime.mjs` 是**未打包源码**，
/// 它 `import '../main/channels/…'` 指向 `.ts`，纯 Node 跑不起来。
///
/// 都找不到返回 `None` —— 调用方据此说「渠道运行时未安装」，
/// 而不是启动一个必然失败的进程刷一屏错误。
pub fn resolve_entry() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("WISHFUL_CLAW_SIDECAR_ENTRY") {
        let path = PathBuf::from(raw);
        if path.is_file() {
            return Some(path);
        }
    }

    let dev_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("sidecar");
    for name in [Path::new("dist").join("runtime.mjs"), Path::new("dist").join("main.mjs")] {
        let dev_path = dev_dir.join(name);
        if dev_path.is_file() {
            return Some(dev_path);
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // 装机版：resources 里只有打包好的 bundle，没有源码，所以不会误命中。
            for base in [dir.join("sidecar"), dir.join("resources").join("sidecar")] {
                for name in ["runtime.mjs", "main.mjs"] {
                    let candidate = base.join(name);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }

    // 兜底：源码树的骨架（协议验证用）
    let skeleton = dev_dir.join("skeleton.mjs");
    if skeleton.is_file() {
        return Some(skeleton);
    }

    None
}

/// 解析 node 可执行文件。打包版优先用随包 runtime，dev 用系统 node。
fn resolve_node() -> String {
    if let Ok(raw) = std::env::var("WISHFUL_CLAW_NODE") {
        if !raw.trim().is_empty() {
            return raw;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("sidecar").join("node.exe");
            if bundled.is_file() {
                return bundled.to_string_lossy().to_string();
            }
        }
    }
    "node".to_string()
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
    let node = resolve_node();

    log_line(&format!("启动 sidecar: {node} {}", entry.display()));

    let mut command = Command::new(&node);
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

fn spawn_stderr_pump(mut stderr: tokio::process::ChildStderr) {
    tauri::async_runtime::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            match stderr.read(&mut buffer).await {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&buffer[..n]);
                    for line in text.lines() {
                        if !line.trim().is_empty() {
                            log_line(&format!("[sidecar] {line}"));
                        }
                    }
                }
                Err(error) => {
                    log_line(&format!("[sidecar] stderr 读取失败: {error}"));
                    break;
                }
            }
        }
    });
}

/// sidecar stdout 的读循环。
///
/// 三件事：回包按 id 唤醒等待者、`kind:"call"` 转发给 worker、`kind:"event"` 转发。
/// **转发用 `spawn` 而不是就地 await** —— 否则一条慢请求会把整个读循环堵住，
/// 排在它后面的回包全部收不到（表现是所有调用一起超时）。
fn spawn_stdout_loop(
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
    });
}

fn dispatch_incoming(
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

// ───────────────────────────── 懒启动槽 ─────────────────────────────

/// sidecar 的「按需拉起」槽位（决策 1：懒启动 + 空闲退出）。
///
/// 为什么是懒启动而不是随壳启动：渠道是「配了才用」的功能，而兄弟的痛点是内存。
/// 常驻一个 Node 进程就是白给 40–60 MB。所以 `AppState` 里只放这个空槽，
/// 第一次真正需要运行时（诊断探针 / 将来点「启动渠道」）才 fork。
///
/// 为什么用 `tokio::sync::Mutex` 而不是 `std::sync::Mutex`：`ensure` 里要
/// `await start()`（握手最长 15s）。用同步锁在 await 期间持锁会卡住整个 runtime 线程，
/// 而且 `MutexGuard` 不是 `Send`，根本编译不过。
///
/// ## 「空闲退出」怎么实现（T-191）
///
/// 这里只放时间戳，回收动作在 [`Slot::reclaim_if_idle`] 里，由 `main.rs` 的后台
/// timer 定期调。**注意 [`Slot::current`] 不刷新时间戳** —— 它是「看一眼」
/// （`plugin:status` 的轮询），不是「干活」。若把看一眼也算活跃，界面每 2 秒轮询
/// 一次就永远不让回收，等于又变回常驻。真正的干活入口显式调 [`Slot::touch`]。
pub struct Slot {
    current: tokio::sync::Mutex<Option<Arc<Sidecar>>>,
    /// 最近一次「真正干活」的时刻（毫秒 from UNIX_EPOCH）。`0` = 从没用过。
    last_used: AtomicU64,
}

impl Default for Slot {
    fn default() -> Self {
        Self::new()
    }
}

impl Slot {
    pub fn new() -> Self {
        Self {
            current: tokio::sync::Mutex::new(None),
            last_used: AtomicU64::new(0),
        }
    }

    /// 记一次「真正干活」（T-191）。见 [`Slot`] 文档里为什么 `current()` 不调它。
    pub fn touch(&self) {
        self.last_used.store(now_millis(), Ordering::SeqCst);
    }

    /// 距离上次干活的毫秒数。`0`（从没用过）返回 `u64::MAX` ——
    /// 没拉起来过就谈不上「空闲」，让调用方一律判为「不急」。
    fn idle_millis(&self) -> u64 {
        match self.last_used.load(Ordering::SeqCst) {
            0 => u64::MAX,
            last => now_millis().saturating_sub(last),
        }
    }

    /// 拿到一个就绪的 sidecar，没有就起一个。
    ///
    /// 持锁贯穿整个启动过程是**故意的**：并发调用应该排队等第一个启动完，
    /// 而不是各起一个进程（两个 sidecar 抢同一个渠道账号必然打架）。
    pub async fn ensure(&self, worker: Arc<Worker>) -> Result<Arc<Sidecar>, String> {
        let mut guard = self.current.lock().await;

        if let Some(existing) = guard.as_ref() {
            if existing.is_ready() {
                self.touch();
                return Ok(Arc::clone(existing));
            }
            // 槽里有但没就绪 ⇒ 上次崩了。清干净再起，别让它留着占位。
            log_line("sidecar 槽里是已死的实例，回收后重启");
            if let Some(dead) = guard.take() {
                dead.shutdown().await;
            }
        }

        let started = start(worker).await?;
        *guard = Some(Arc::clone(&started));
        self.touch();
        Ok(started)
    }

    /// 已就绪的实例，没有则 `None`。**不会**触发启动 —— 诊断用。
    ///
    /// **也不刷新 `last_used`**（T-191）：`plugin:status` 走这条路，而它是
    /// 界面轮询出来的「看一眼」。若算作活跃，回收永远不会触发。
    pub async fn current(&self) -> Option<Arc<Sidecar>> {
        self.current
            .lock()
            .await
            .as_ref()
            .filter(|s| s.is_ready())
            .map(Arc::clone)
    }

    /// 空闲回收（T-191）：超过 `idle_limit` 没有任何「真正干活」就停掉进程。
    ///
    /// 返回 `true` 表示这次真回收了。
    ///
    /// ## 为什么必须问一遍 `sidecar/channels`
    ///
    /// 渠道是长连接（Telegram polling / 飞书 webhook / 微信长链），进程一杀就掉线。
    /// 而「有没有活跃渠道」只有 sidecar 自己知道。所以只要还有 `running` 的渠道，
    /// 这次回收就放弃，并把时间戳推后 —— 长连接本身就是「在用」。
    ///
    /// **只保护 `running`，不保护 `error`**：`error` 表示启动失败（token 错/网络不通），
    /// 不持有连接。若把 `error` 也算活跃，一个配错凭证的渠道能让 sidecar 永不回收 ——
    /// 那正好是这个需求要修的病。
    pub async fn reclaim_if_idle(&self, idle_limit: Duration) -> bool {
        if self.idle_millis() < idle_limit.as_millis() as u64 {
            return false;
        }

        // 先做一次不看锁的快速判断：槽空就没得回收。
        // 真正取用还是要在锁里做，避免和 ensure 打架。
        let mut guard = self.current.lock().await;
        let Some(existing) = guard.as_ref().map(Arc::clone) else {
            return false;
        };

        // 拿到锁之后再看一次时间戳 —— 期间可能刚有 touch。
        if self.idle_millis() < idle_limit.as_millis() as u64 {
            return false;
        }

        // 槽里是已死的实例：`current()` 看不见它、`ensure()` 要等下次真调用才清，
        // 这里顺手收掉。它的 `invoke` 必然失败，不能拿去问渠道状态。
        if !existing.is_ready() {
            log_line("sidecar 已退出（未就绪），回收槽位");
            *guard = None;
            drop(guard);
            existing.shutdown().await;
            return true;
        }

        let keep = match existing
            .invoke("sidecar/channels", MpValue::Map(vec![]))
            .await
        {
            Ok(result) => channels_have_running(&result),
            // 问不出来：可能是进程正处在半死状态。别用「保留」来掩盖 ——
            // 那样一个卡死的进程会永远占着 60 MB。回收，让下次 ensure 重起。
            Err(error) => {
                log_line(&format!("空闲回收前查询渠道状态失败，按空闲处理：{error}"));
                false
            }
        };

        if keep {
            // 长连接本身就是「在用」，把倒计时推后。
            self.touch();
            return false;
        }

        log_line("sidecar 空闲超时，回收进程");
        *guard = None;
        drop(guard);
        existing.shutdown().await;
        true
    }

    /// 应用退出时调用。
    pub async fn shutdown(&self) {
        if let Some(sidecar) = self.current.lock().await.take() {
            sidecar.shutdown().await;
        }
    }

    pub async fn status_json(&self) -> JsonValue {
        let current = self.current.lock().await;
        match current.as_ref() {
            Some(sidecar) => json!({
                "running": sidecar.is_ready(),
                "pid": sidecar.pid(),
                "entry": resolve_entry().map(|p| p.to_string_lossy().to_string()),
                "node": resolve_node(),
            }),
            None => json!({
                "running": false,
                "pid": 0,
                "entry": resolve_entry().map(|p| p.to_string_lossy().to_string()),
                "node": resolve_node(),
            }),
        }
    }
}

// ───────────────────────── 空闲回收（T-191）─────────────────────────

/// 多久没「真正干活」就收掉 sidecar。
///
/// 10 分钟的取舍：渠道是「人在用」的功能，10 分钟没有任何发消息动作基本就是走了；
/// 但又不能太短 —— 用户切去干别的活再回来，不该重新等一次冷启动（约 0.5s）。
const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// 检查间隔。比 `IDLE_TIMEOUT` 小一个数量级，回收延迟最多一分钟，代价可忽略。
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(60);

/// 起一个后台循环，定期回收空闲的 sidecar（T-191）。
///
/// 只做一件事：调 [`Slot::reclaim_if_idle`]。槽为空 / 没到阈值时它自己会立刻返回，
/// 所以这个循环在不用渠道的应用里几乎零成本。
pub fn install_idle_reclaimer(slot: Arc<Slot>) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(IDLE_CHECK_INTERVAL).await;
            slot.reclaim_if_idle(IDLE_TIMEOUT).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_has_big_endian_length_header() {
        let framed = frame(vec![1, 2, 3]).unwrap();
        assert_eq!(framed.len(), FRAME_HEADER_BYTES + 3);
        assert_eq!(&framed[..4], &[0, 0, 0, 3]);
        assert_eq!(&framed[4..], &[1, 2, 3]);
    }

    #[test]
    fn frame_rejects_oversized_body() {
        assert!(frame(vec![0u8; MAX_FRAME_BYTES + 1]).is_err());
    }

    #[test]
    fn encode_invoke_carries_kind_id_method_params() {
        let params = MpValue::Map(vec![(MpValue::from("a"), MpValue::from(1))]);
        let framed = encode_invoke(42, "channel/start", params).unwrap();
        let body = &framed[FRAME_HEADER_BYTES..];
        let value = rmpv::decode::read_value(&mut &body[..]).unwrap();
        assert_eq!(mp_str(&value, "kind").as_deref(), Some("invoke"));
        assert_eq!(mp_u64(&value, "id"), Some(42));
        assert_eq!(mp_str(&value, "method").as_deref(), Some("channel/start"));
        assert!(mp_get(&value, "params").is_some());
    }

    #[test]
    fn encode_hello_carries_kind_and_token() {
        let framed = encode_hello("abc").unwrap();
        let body = &framed[FRAME_HEADER_BYTES..];
        let value = rmpv::decode::read_value(&mut &body[..]).unwrap();
        assert_eq!(mp_str(&value, "kind").as_deref(), Some("hello"));
        assert_eq!(mp_str(&value, "token").as_deref(), Some("abc"));
    }

    #[test]
    fn call_result_ok_variant() {
        let reply = encode_call_result(7, Ok(MpValue::from("done")));
        assert_eq!(mp_str(&reply, "kind").as_deref(), Some("call-result"));
        assert_eq!(mp_u64(&reply, "id"), Some(7));
        assert_eq!(mp_bool(&reply, "ok"), Some(true));
        assert_eq!(
            mp_get(&reply, "result").and_then(|v| v.as_str()),
            Some("done")
        );
    }

    #[test]
    fn call_result_err_variant() {
        let reply = encode_call_result(8, Err("boom".to_string()));
        assert_eq!(mp_u64(&reply, "id"), Some(8));
        assert_eq!(mp_bool(&reply, "ok"), Some(false));
        assert_eq!(mp_str(&reply, "error").as_deref(), Some("boom"));
        // 失败时不该带 result —— 两个字段同时存在会让 sidecar 侧判断歧义
        assert!(mp_get(&reply, "result").is_none());
    }

    #[test]
    fn call_and_invoke_kinds_are_distinct() {
        // 回归闸：两个方向共用一个 kind 会让回包串台（见模块头注释）
        let invoke = encode_invoke(1, "x", MpValue::Nil).unwrap();
        let invoke_value = rmpv::decode::read_value(&mut &invoke[FRAME_HEADER_BYTES..]).unwrap();
        assert_eq!(mp_str(&invoke_value, "kind").as_deref(), Some("invoke"));

        let reply = encode_call_result(1, Ok(MpValue::Nil));
        assert_eq!(mp_str(&reply, "kind").as_deref(), Some("call-result"));
    }

    #[test]
    fn mp_helpers_tolerate_non_map() {
        assert!(mp_str(&MpValue::Nil, "x").is_none());
        assert!(mp_u64(&MpValue::Nil, "x").is_none());
        assert!(mp_bool(&MpValue::Nil, "x").is_none());
        assert!(mp_get(&MpValue::Nil, "x").is_none());
    }

    /// 回归闸（T-157）：dev 段必须命中**构建产物**，不能命中未打包源码。
    ///
    /// `src/sidecar/runtime.mjs` 是源码，`import '../main/channels/…'` 指向 `.ts`，
    /// 纯 Node 直接跑会失败。曾经两者共用一个名字表，命中的就是源码。
    #[test]
    fn resolve_entry_uses_bundled_runtime_in_dev() {
        // 显式指定入口时这条断言无意义（那是给人做反向验证的通道）
        if std::env::var("WISHFUL_CLAW_SIDECAR_ENTRY").is_ok() {
            return;
        }
        // dist 没构建过就跳过 —— 别把一个「忘了跑 build-sidecar」判成代码缺陷
        let bundled = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("sidecar")
            .join("dist")
            .join("runtime.mjs");
        if !bundled.is_file() {
            return;
        }

        let entry = resolve_entry().expect("dev 环境应能找到 sidecar 入口");
        let text = entry.to_string_lossy().replace('\\', "/");
        assert!(
            text.ends_with("sidecar/dist/runtime.mjs"),
            "应命中构建产物，实际 {text}"
        );
    }

    // ── T-191 空闲回收的纯逻辑 ──

    /// 造一条 `sidecar/channels` 回包里的渠道条目。
    fn channel_entry(id: &str, status: &str) -> MpValue {
        MpValue::Map(vec![
            (MpValue::from("id"), MpValue::from(id)),
            (MpValue::from("status"), MpValue::from(status)),
        ])
    }

    #[test]
    fn running_channel_blocks_reclaim() {
        let result = MpValue::Array(vec![channel_entry("a", "running")]);
        assert!(
            channels_have_running(&result),
            "有 running 渠道时不能回收 —— 那是长连接"
        );
    }

    #[test]
    fn stopped_and_error_channels_do_not_block() {
        // error 是「启动失败」，不持有连接。若把它算活跃，
        // 一个配错 token 的渠道能让 sidecar 永不回收 —— 正是 T-191 要修的病。
        let result = MpValue::Array(vec![
            channel_entry("a", "stopped"),
            channel_entry("b", "error"),
        ]);
        assert!(!channels_have_running(&result));
    }

    #[test]
    fn running_among_others_blocks() {
        let result = MpValue::Array(vec![
            channel_entry("a", "stopped"),
            channel_entry("b", "running"),
        ]);
        assert!(channels_have_running(&result));
    }

    #[test]
    fn empty_or_malformed_channels_do_not_block() {
        assert!(!channels_have_running(&MpValue::Array(vec![])));
        // sidecar 若回了个非数组（或错误对象），不能当成「有活跃渠道」。
        assert!(!channels_have_running(&MpValue::Nil));
        assert!(!channels_have_running(&MpValue::Map(vec![])));
    }

    #[test]
    fn fresh_slot_reports_max_idle() {
        // 从没拉起过 ⇒ last_used == 0 ⇒ u64::MAX，任何阈值都判「不急」。
        let slot = Slot::new();
        assert_eq!(slot.idle_millis(), u64::MAX);
    }

    #[test]
    fn touch_resets_idle_counter() {
        let slot = Slot::new();
        slot.touch();
        // 刚记过 ⇒ 接近 0，远小于任何有意义的阈值。
        assert!(slot.idle_millis() < 5_000, "touch 之后空闲时长应归零");
    }
}
