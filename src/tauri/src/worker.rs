// 超标待拆分（2026-11-12，行数以实际为准）：T-284 的隐藏控制台 + stderr 转存把它推过了 500 行。
//
// 已拆出：`worker/stream.rs`（skip_value / peek_event_name）、`worker/pending.rs`（在途表 + 断连收尾）、
// `worker/locate.rs`（找可执行 + 端点名）。本文件留**连接槽、请求、读循环、分发**。
//
// 剩下的拆分方向（两步都不需要新增中间层，属「拆得动、这轮没排上」，**不是豁免**）：
//   ① `spawn_conn`（起进程 + `hide_console` + stderr 转存线程 + 握手）整体搬到 `worker/spawn.rs`
//      —— 它只跟「怎么把进程拉起来并连上」有关，与请求分发无数据依赖；
//   ② `encode_request` / `frame` 搬到 `worker/frame.rs`，本文件只剩 连接槽 + `request` + `read_loop` + `dispatch`。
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
//!
//! ## T-254：为什么要有一个可替换的连接槽
//!
//! 旧实现的 `NativeWorker` 每次 `request()` 都先 `await this.ensureStarted()`，
//! 所以 worker 挂了之后**下一次请求会把它重新拉起来**。本仓原来没有这一层：
//! `AppState.worker` 是不可变的 `Arc<Worker>`，读循环一断，后续所有请求都在
//! 写同一根死管道 —— 用户感知是「点什么都没反应」。
//!
//! 现在 `conn` 是一个 `Mutex<Option<Conn>>`：
//!
//! - 每个 `Conn` 自带一份**独立的**在途表和 alive 标记（新旧读循环不会互相 drain）；
//! - 读循环退出时把 alive 置 false，下一次 `request()` 发现后**重新 spawn + 连接**；
//! - 重连是**惰性**的：断连当下什么都不做，等第一个请求来才动 —— 与旧实现一致。
//!   主动重试要额外处理「连续失败要不要退避」，而惰性重连天然只有「用户真的要用」
//!   才会发生，不会在 worker 一直起不来时空转重试。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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
mod pending;
mod stream;

use locate::{create_endpoint, resolve_worker_path};
use pending::{notify_disconnected, notify_reconnected, PendingMap};

/// T-639：本进程是否已经成功连接过一次 worker。
///
/// 与 sidecar 侧的 `EVER_READY`（`sidecar/spawn.rs:46`）同一个意思：
/// 只有**换了一条命**才该补发 `reconnected`；首启发出去只会让渲染端
/// 对着一个还没建过 tab 的 store 做一次空对账。
static EVER_CONNECTED: AtomicBool = AtomicBool::new(false);
use stream::peek_event_name;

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

/// 一次连接的全部家当。
///
/// **必须每连接一份**：`pending` 和 `alive` 跟着它一起换。共用一张在途表时，
/// 新旧两个读循环会互相 drain 对方还没回包的请求 —— 表现是重连之后
/// 随机报「worker 通道断开」，且查询明明有回包。
struct Conn {
    /// 写半。**不需要单独的锁**：所有写都发生在 `Worker::conn` 那把锁里，
    /// 天然串行 —— 帧是变长，并发写会撕裂字节流。
    writer: WriteHalf<NamedPipeClient>,
    pending: Arc<Mutex<PendingMap>>,
    /// 读循环还活着吗。一旦置 false，下一次 `request()` 就会重建连接。
    alive: Arc<AtomicBool>,
    /// 活着就行 —— 不主动 kill；换连接/Drop 时在 `Drop` 里收尾。
    child: Child,
}

impl Drop for Conn {
    fn drop(&mut self) {
        // 旧连接被换掉 ⇒ 那个 worker 进程已经没有读者了，必须杀。
        // 不杀的话每重连一次就在机器上留一个孤儿 worker（还占着 index.db）。
        if let Err(error) = self.child.kill() {
            log_line(&format!("回收旧 worker 进程失败: {error}"));
        }
    }
}

pub struct Worker {
    /// 连接槽。`None` = 还没连过或上一次被换掉；`Some` 也可能已经死（看 `Conn::alive`）。
    conn: tokio::sync::Mutex<Option<Conn>>,
    next_id: AtomicU64,
    /// 启动时结算一次路径，重连时不用再找一遍（重连发生得比启动频繁）。
    worker_path: PathBuf,
    /// 读循环每条事件都要用，所以存在 `Worker` 上而不是跟着 `Conn` 走。
    sink: EventSink,
    /// 最近一次**成功**连接的端点名。
    ///
    /// 排查「worker 连不上 / 连错实例」时唯一能定位的就是这条字符串 ——
    /// 机器上同时跑 Electron 版和 Tauri 版时，两个 worker 的 pipe 名不同，
    /// 日志里没有它就分不清谁连了谁。断连后保留旧值，方便看出「最后连的是哪根」。
    endpoint_name: Mutex<String>,
}

impl Worker {
    /// 最近一次成功连接时的 pipe 端点名。用于诊断日志与错误文案。
    pub fn endpoint(&self) -> String {
        self.endpoint_name
            .lock()
            .map(|name| name.clone())
            .unwrap_or_default()
    }

    /// 启动 worker 并连上 pipe。`event_sink` 会被读任务长期调用。
    ///
    /// 首连失败**必须**冒泡出去：`boot_worker` 会把窗口照常开出来并显示「连接失败」，
    /// 比一个连不上还假装正常的界面强。
    pub fn start(event_sink: EventSink) -> Result<Arc<Self>, String> {
        let worker_path = resolve_worker_path().ok_or_else(|| {
            format!(
                "找不到 {}（可用 WISHFUL_CLAW_WORKER_PATH 覆盖）",
                crate::brand::WORKER_EXE_NAME
            )
        })?;

        let worker = Arc::new(Self {
            conn: tokio::sync::Mutex::new(None),
            next_id: AtomicU64::new(1),
            worker_path,
            sink: event_sink,
            endpoint_name: Mutex::new(String::new()),
        });

        // setup() 是同步上下文，这里借 Tauri 的 runtime 把异步连接跑完。
        let worker_for_boot = Arc::clone(&worker);
        tauri::async_runtime::block_on(async move {
            let mut slot = worker_for_boot.conn.lock().await;
            worker_for_boot.ensure_conn(&mut slot).await
        })?;

        Ok(worker)
    }

    /// 发一个请求并等响应。`params` 必须是 MessagePack 的 Map（worker 侧按对象解析）。
    ///
    /// 连接不可用时（首次没连上、或读循环已经退出）会**先重连再发** —— 这就是
    /// 旧实现 `ensureStarted()` 的等价物。断连后不会主动重试：用户不发请求，
    /// 就没有理由每 5 秒去 spawn 一个起不来的进程。
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        // 先在锁外把帧编好：编码失败没道理占着连接锁。
        let frame = encode_request(id, method, params)?;
        let (tx, rx) = tokio::sync::oneshot::channel();

        // 插表**必须在拿到活连接之后**：读循环一退出会把表里剩下的全部叫醒，
        // 先插后连的话，这条刚插进去的请求会被上一代的收尾「连坐」。
        let pending = {
            let mut slot = self.conn.lock().await;
            self.ensure_conn(&mut slot).await?;
            let Some(conn) = slot.as_mut() else {
                return Err(format!("worker 不可用: {method}"));
            };
            let pending = Arc::clone(&conn.pending);
            {
                let mut map = pending.lock().map_err(|_| "pending 表被毒化".to_string())?;
                map.insert(id, tx);
            }

            if let Err(e) = conn.writer.write_all(&frame).await {
                discard_pending(&pending, id);
                conn.alive.store(false, Ordering::SeqCst);
                return Err(format!("写 pipe 失败: {e}"));
            }
            if let Err(e) = conn.writer.flush().await {
                discard_pending(&pending, id);
                conn.alive.store(false, Ordering::SeqCst);
                return Err(format!("flush pipe 失败: {e}"));
            }
            // 锁在这里释放：等回包期间不能让别的请求排在这把锁后面。
            pending
        };

        match tokio::time::timeout(timeout.unwrap_or(DEFAULT_TIMEOUT), rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("worker 通道断开: {method}")),
            Err(_) => {
                discard_pending(&pending, id);
                Err(format!("worker 请求超时: {method}"))
            }
        }
    }

    /// 确保槽里是一个**活**连接，否则重建。调用方必须持有 `conn` 锁。
    async fn ensure_conn(&self, slot: &mut Option<Conn>) -> Result<(), String> {
        let alive = slot
            .as_ref()
            .is_some_and(|conn| conn.alive.load(Ordering::SeqCst));
        if alive {
            return Ok(());
        }
        if slot.is_some() {
            log_line("worker 连接已断开，正在重新拉起");
        }
        // 先丢掉旧的（`Drop` 里会 kill 掉那个已经没有读者的 worker 进程）。
        *slot = None;
        *slot = Some(self.spawn_conn().await?);
        Ok(())
    }

    /// 起一个 worker 进程并连上它的 pipe。
    async fn spawn_conn(&self) -> Result<Conn, String> {
        let endpoint = create_endpoint();
        let worker_path = &self.worker_path;

        log_line(&format!(
            "spawning worker: {} --ipc {}",
            worker_path.display(),
            endpoint
        ));

        let mut cmd = Command::new(worker_path);
        // T-284：worker 是 console 子系统程序，不隐藏就会弹一个 cmd 窗口（每次重连都弹）。
        crate::proc::hide_console(&mut cmd);
        cmd.arg("--ipc")
            .arg(&endpoint)
            .current_dir(worker_path.parent().unwrap_or_else(|| std::path::Path::new(".")))
            // stdout 丢掉（worker 的业务输出全走管道帧）。**窗口消失靠的是上面那句
            // `hide_console`（CREATE_NO_WINDOW），不是这里的重定向** —— 2026-11-12 的
            // 对照实验（T-284 第八节）实测：不设 flag 时，无论 stream 是否重定向，
            // 都会出现一个可见的 `PseudoConsoleWindow`。
            //
            // stderr 仍然接成管道：壳是 windows 子系统（无控制台），worker 的
            // `Console.Error` 没有窗口可写就只能白丢。接管道后逐行转存壳日志
            // （下面 `spawn_stderr_pump`），设置 → 日志里能看，dev 终端也照旧看得见。
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        // T-165（2026-11-08）：**显式**喂环境，不再靠「父进程设过、子进程自然继承」这个假设。
        //
        // 这个假设已经咬过一次：main.rs 只在 dev 分支 set_var，prod 分支没设，
        // 于是打包版 worker 回落到 ~/.wishful-claw（**正式库**），壳自己却在
        // ~/.wishful-claw —— 两边分叉，而且全程静默，只在 db/initialize 的
        // 返回值里露出一句看不懂的 TypeInitialization_Type_NoTypeAvailable。
        //
        // 现在从本进程环境读回来再显式 env 一次：值仍来自 main.rs 的统一结算点，
        // 但「worker 到底拿到了什么」在这一行是一目了然的，不用跨文件推断。
        // 缺了就记一条 —— 宁可日志吵，也不要静默落到别的库上。
        //
        // 重连走的也是这里，所以**重连出来的 worker 与首次启动环境完全一致**，
        // 不会出现「重启后忽然连到正式库」这种事。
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

        // 日志等级（T-381 / T-683）：WorkerLog 只认环境变量，不读壳的构建形态与设置页；
        // 不注入就会落到 C# 默认 WARN。把壳结算好的当前等级原样带过去：
        // 跟随设置值（dev 未改设置时为 debug，安装版未改设置时为 error）。
        cmd.env(
            "WISHFUL_CLAW_LOG_LEVEL",
            crate::log::min_level().as_config_str(),
        );

        // T-529：Agent 侧「用哪个 shell」。**必须在这里注入** ——
        // TS 侧 `native-worker.ts` 的 `WISHFUL_SHELL` 在打包时被
        // `native-worker-shim.mjs` 整段替换掉，真壳的 worker 只由本函数拉起，
        // 所以那段代码从来没执行过（表现为「选了 pwsh 只有终端变」）。
        //
        // 规则的翻译（pwsh 意图 → 数据目录里的绝对路径）在
        // `runtime_pwsh::resolve_shell_from_settings` 里，与 TS 侧
        // `resolvePwshShell` 同口径：注入点在哪，翻译就得在哪。
        //
        // 没配 / 没装运行时都**不注入**，交给 C# 候选链回落平台默认 ——
        // 静默塞一个 `powershell.exe` 会把「我选了 pwsh 怎么还是 5.1」变成查不出来的假象。
        match std::env::var("WISHFULCLAW_DATA_DIR") {
            Ok(dir) => {
                if let Some(shell) = crate::pwsh_shell::resolve_shell_from_settings(std::path::Path::new(&dir)) {
                    log_line(&format!("[worker] 注入 WISHFUL_SHELL = {shell}"));
                    cmd.env("WISHFUL_SHELL", &shell);
                }
            }
            Err(_) => {} // 上一条循环已经为缺失的数据目录记过日志了
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 worker 失败: {e}"))?;

        // T-284：把 worker 的 stderr 逐行转进壳日志。
        //
        // 独立线程而不是 tokio task：这里读的是**阻塞** pipe，占一个 task 会把
        // 调度器线程按在 `read` 上。线程在 stderr EOF（worker 退出）时自然结束。
        if let Some(stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    if !line.trim().is_empty() {
                        // 原样保留 worker 自己的前缀（`[WishfulClawWorker][…][WARN]`）——
                        // 那是排障时唯一的来源信息，别在壳里改写它。
                        crate::log::log_from("worker", &line);
                    }
                }
            });
        }

        let client = match connect(&endpoint).await {
            Ok(client) => client,
            Err(e) => {
                // 连不上要把它收掉，否则这个进程会在后台一直等一根没人连的管子。
                let mut child = child;
                let _ = child.kill();
                return Err(e);
            }
        };
        let (reader, writer) = tokio::io::split(client);

        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));

        // ── 读任务：切帧 → 响应唤醒 pending / 事件交给 sink ──
        {
            let pending_for_reader = Arc::clone(&pending);
            let sink_for_reader = Arc::clone(&self.sink);
            let alive_for_reader = Arc::clone(&alive);
            tauri::async_runtime::spawn(async move {
                read_loop(reader, pending_for_reader, sink_for_reader, alive_for_reader).await;
            });
        }

        if let Ok(mut name) = self.endpoint_name.lock() {
            *name = endpoint;
        }
        log_line("worker pipe 已连接");

        // T-639：曾经连上过 ⇒ 这是 worker 换的一条新命（崩了被 `ensure_alive` 拉起）。
        // 断连时渲染端已经把 tab 标红（`markAllDead`），但没有任何人会再来对账；
        // 补这一条 `reconnected`，`App.tsx:379-385` 才会调 `reconcileWithHost()`，
        // 把 host 已经不认识的 tab 收敛掉（T-378 刀 2 的设计至此才真正跑起来）。
        //
        // 放置点选在「pipe 已连上」之后而不是进程 spawn 成功时：连不上 pipe 的
        // worker 既发不了请求也不认识任何终端，那时广播会让渲染端对一次假账。
        if EVER_CONNECTED.swap(true, Ordering::SeqCst) {
            notify_reconnected(&self.sink);
        }

        Ok(Conn {
            writer,
            pending,
            alive,
            child,
        })
    }
}

/// 把一条还没等到回包的请求从表里摘掉。
///
/// 摘不到不算错：读循环可能已经把它 drain 走并叫醒过（那条路径会 send 一个 Err），
/// 这时 `oneshot` 的另一端已经收到了结果，这里再来一次是空操作。
fn discard_pending(pending: &Arc<Mutex<PendingMap>>, id: u64) {
    if let Ok(mut map) = pending.lock() {
        map.remove(&id);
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
    alive: Arc<AtomicBool>,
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
    // 顺序：先标死让下一次 `request()` 知道要重连，再唤醒在途请求 + 通知界面。
    alive.store(false, Ordering::SeqCst);
    notify_disconnected(&pending, &sink);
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
