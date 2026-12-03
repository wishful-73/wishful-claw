using System.Text;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Worker.Terminal;

/// <summary>`terminal:output` 的载荷：与 TS 侧 <c>TerminalOutputEvent</c> 同名同义。</summary>
public sealed record TerminalOutputEvent(string Id, string Data, long Seq);

/// <summary>`terminal:exit` 的载荷。C# 侧没有信号概念（ConPTY 只给退出码），`signal` 恒缺省。</summary>
public sealed record TerminalExitEvent(string Id, int ExitCode);

/// <summary>一个会话的对外记录，字段对着 TS 侧 <c>toSessionRecord</c>。</summary>
/// <remarks>
/// <c>Buffer</c> 是刀 2c 补的：TS 侧 <c>terminal:get</c> 恒带 buffer（<c>getTerminalSessionSnapshot</c>），
/// 渲染层重载窗口后靠它把 xterm 画回原样。<b>默认 null ⇒ 不进 JSON</b>（源生成器的
/// <c>WhenWritingNull</c>），所以不带 buffer 的调用方形状不变。
/// </remarks>
public sealed record TerminalSessionRecord(
    string Id,
    string Shell,
    string Cwd,
    int Cols,
    int Rows,
    long CreatedAt,
    bool IsRunning,
    string Title,
    string? SessionId,
    string? ProjectId,
    int? ExitCode,
    string? Owner = null,
    string? Buffer = null);

/// <summary>
/// `terminal/read` 的返回 —— 形状对着 TS 侧 `handleTerminalRead` 的回执，不是对着 `terminal/get`。
/// </summary>
/// <remarks>
/// <para>
/// 读它的是 worker 里的 agent executor（`AgentRuntimeTerminalExecutor.ReadAsync`），
/// 它按 `success` / `terminalId` / `status` / `text` 投影给模型。刀 2c 里这里曾回
/// `{ id, chunks }` —— 形状不对不会报错，只会**恒**回「Failed to read terminal.」，
/// 因为 executor 读不到 `success` 就走了失败分支（2026-12-03 老大在 dev 实测到）。
/// </para>
/// <para>
/// `CommandExitCode` / `CommandRunning` 双轨期不报（与 `TerminalStartResult` 同口径）：
/// C# 侧没有哨兵判据，报 `false` 会让模型以为命令没在跑。
/// </para>
/// </remarks>
public sealed record TerminalReadResult(
    bool Success,
    string? TerminalId,
    string? Status,
    string? Text,
    int? ExitCode,
    string? Note,
    string? Error);

/// <summary>
/// `terminal/resize` 的返回。字段对着 TS 侧 resize handler：`{ success, unchanged? }` / `{ error }`。
/// </summary>
/// <remarks>
/// `unchanged` 不是装饰：TS 侧同一尺寸就不碰 pty（T-274 §5.5），因为 Windows 上
/// PSReadLine 收到 resize 会把当前输入行整个重画一遍，而重画是纯增量写进 pty 流的 ——
/// 多余的一次 resize 就会让缓冲里多一份「prompt + 已输入命令」。
/// </remarks>
public sealed record TerminalResizeResult(bool Success, bool Unchanged, string? Error);

/// <summary>`terminal/list` 的返回。</summary>
public sealed record TerminalListResult(IReadOnlyList<TerminalSessionRecord> Sessions);

/// <summary>
/// `terminal/create` / `terminal/get` 的返回。失败时 `session` 为空、`error` 带原因 ——
/// 与 TS 侧「返回 `{ error }` 而不是抛」一致，调用方要把它变成一句给用户看的话。
/// </summary>
public sealed record TerminalSessionResult(TerminalSessionRecord? Session, string? Error);

/// <summary>
/// `terminal/start` 的返回 —— 形状对着 TS 侧 `handleTerminalStart` 的回执，因为读它的是
/// worker 里的 agent executor（`AgentRuntimeTerminalExecutor.ProjectStartResult`），
/// 它按 `success` / `terminalId` / `status` / `reused` / `tail` / `commandRunning` 投影给模型。
/// </summary>
/// <remarks>
/// `Reused` 是 `bool?`：失败时 TS 不写这个字段，而 `false` 与「没有这个字段」对模型是两句话
/// （一个是新 shell，一个是根本没起）。`WhenWritingNull` 会把 null 略掉，形状正好对上。
/// <para>
/// T-568 补了 `CommandRunning` 与 `Note`：executor 的 <c>ProjectStartResult</c> 两个字段都读
/// （`note` 是「attach 到还在跑的」还是「重敲了一遍」的差别，模型靠它判断 tail 的含义），
/// 原来 C# 侧一个都不发 —— 又一个「读得到、写不出」的坑。
/// </para>
/// </remarks>
public sealed record TerminalStartResult(
    bool Success,
    string? TerminalId,
    string? Status,
    bool? Reused,
    string? Tail,
    int? ExitCode,
    string? Error,
    bool? CommandRunning = null,
    string? Note = null);

/// <summary>`terminal/stop` 的返回 —— TS 侧是 `{ success, terminalId, status: 'stopped' }`。</summary>
public sealed record TerminalStopResult(bool Success, string? TerminalId, string? Status, string? Error);

/// <summary>
/// 终端域的门面：会话表 + 真 pty 句柄 + 反向帧。<b>worker 里唯一持有进程的资源。</b>
/// </summary>
/// <remarks>
/// <para>
/// 刀 2b（2026-12-02）。为什么把「发事件」放在这一层而不是 pty 封装里：事件必须发在
/// **建会话那个请求的上下文**上（`ForBackgroundOperation()`），而上下文属于 IPC，
/// <see cref="PtyBackend"/> 不该知道 IPC 长什么样。
/// </para>
/// <para>
/// **双轨期它是惰性的**：没有请求进来就一个 shell 都不起，现网仍走 sidecar 的 node-pty。
/// 刀 2c 才会按开关把壳侧 `terminal:*` 分流到这条路上。
/// </para>
/// </remarks>
public sealed class TerminalManager : IAsyncDisposable
{
    /// <summary>与 TS `INITIAL_OUTPUT_WAIT_MS` 同值（120 ms）。</summary>
    private const int InitialOutputWaitMs = 120;

    /// <summary>与 TS `COMMAND_SUBMIT_DELAY_MS` 同值（250 ms）：等首屏落地再敲命令。</summary>
    private const int CommandSubmitDelayMs = 250;

    /// <summary>
    /// 沉默多久算「这条命令跑完了」（T-573 刀 5）。
    /// </summary>
    /// <remarks>
    /// 这个数是启发式的唯一旋钮：太小会把大命令的平稳输出当成结束，太大则复用时白等。
    /// 取 1.5 s：比交互式 shell 两次输出之间的正常间隔宽裕，又不至于让模型干等。
    /// **它不参与任何文本处理** —— 只决定走「attach 还在跑的」还是「重敲」。
    /// </remarks>
    private const long CommandIdleQuietMs = 1_500;

    private readonly PtySessionRegistry _registry = new();
    private readonly Dictionary<string, TerminalSessionRuntime> _runtimes = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private int _disposed;

    /// <summary>
    /// 壳侧注入的「用户选的那个 shell」（T-529 / T-527 §8.4 的唯一注入点）。
    ///
    /// 进程起来时读一次：worker 的整个生命周期里这个值不会变（换设置要重启，壳侧也是这么
    /// 跟用户说的），每次建会话都去读环境变量只是白花时间。
    /// 没注入时为空串 —— 候选链与 T-567 之前逐项一致。
    /// </summary>
    private static readonly string InjectedShell =
        Environment.GetEnvironmentVariable("WISHFUL_SHELL")?.Trim() ?? string.Empty;

    /// <summary>建一个会话并起真 shell。配额满 / 起不来时返回 null，原因写进 <paramref name="error"/>。</summary>
    public PtySession? Create(PtySessionSpec spec, IWorkerRequestContext context, out string? error)
    {
        ArgumentNullException.ThrowIfNull(context);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        if (!PtyBackend.IsSupported)
        {
            error = "ConPTY is not available on this machine (Windows 10 1809+ required).";
            return null;
        }

        // T-567：先定「试哪个 shell」，再建账 —— 账本里的 Shell、派生出来的标题、真起的进程
        // 必须是同一个值。以前账本只认 spec.Shell，而 agent 的 terminal:start 不带这个字段，
        // 于是记录里写着空串、实际起的是 powershell.exe（5.1），设置里选的 pwsh 被整个跳过。
        spec = spec with { Shell = TerminalShellPreference.Resolve(spec.Shell, InjectedShell) };
        var session = _registry.TryCreate(spec, out error);
        if (session is null) return null;

        // 事件要活过这次请求（输出是异步来的），所以取一份背景上下文 ——
        // 它的 CancellationToken 绑的是**连接**，不是请求，连接断了才会取消。
        var runtime = new TerminalSessionRuntime(_registry, session, context.ForBackgroundOperation(), OnSessionExited);

        PtyBackend backend;
        try
        {
            backend = PtyBackend.Start(
                spec,
                data => runtime.HandleOutputAsync(data),
                exitCode => runtime.HandleExitAsync(exitCode));
        }
        catch (Exception ex)
        {
            _registry.Remove(session.Id);
            WorkerLog.Warn($"terminal create failed shell={spec.Shell} error={ex.GetType().Name}: {ex.Message}");
            error = ex.Message;
            return null;
        }

        runtime.Attach(backend);
        lock (_gate)
        {
            _runtimes[session.Id] = runtime;
        }

        // `terminal:created`：TS 侧建会话时也会推这一帧（渲染层靠它先建 tab，且已经处理了
        // 「事件比回包先到」的排序，见 T-360）。这里不等它 —— 泵线程已经在跑了，
        // 先建好账、先回包，事件自己会到。
        _ = runtime.EmitCreatedAsync();

        WorkerLog.Info(
            $"terminal session created id={session.Id} pid={backend.ProcessId} shell={session.Shell} " +
            $"size={session.Cols}x{session.Rows}");

        if (!string.IsNullOrWhiteSpace(spec.Command))
        {
            _ = runtime.StartInitialCommand(
                spec.Command,
                TimeSpan.FromMilliseconds(InitialOutputWaitMs),
                TimeSpan.FromMilliseconds(CommandSubmitDelayMs));
        }

        return session;
    }

    /// <summary>
    /// `terminal/start` 专用：建会话，并且**等命令真的敲进 shell**。
    /// </summary>
    /// <remarks>
    /// 为什么不能 `Create` 完直接 `ReadFresh`：<see cref="Create"/> 里提交命令是 fire-and-forget
    /// （正向 create 不该被那 370 ms 拖住），而 start 要回给模型的 `tail` 恰恰是
    /// 「提示符 + 命令回显」这一屏。抢在提交之前读，模型会拿到空 tail 并以为命令没起来。
    /// </remarks>
    public async Task<(PtySession? Session, string? Error)> CreateWithCommandAsync(
        PtySessionSpec spec,
        IWorkerRequestContext context)
    {
        var session = Create(spec, context, out var error);
        if (session is null) return (null, error);

        TerminalSessionRuntime? runtime;
        lock (_gate)
        {
            _runtimes.TryGetValue(session.Id, out runtime);
        }

        if (runtime is not null && !string.IsNullOrWhiteSpace(spec.Command))
        {
            await runtime.SubmitTask.ConfigureAwait(false);
        }

        return (session, null);
    }

    /// <summary>
    /// `terminal/start` 的复用判据（T-568）：同一条命令已经在同一个 session 里跑着，
    /// 就不要为它再花一个 pty。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 三条分支逐项对照 TS `handleTerminalStart`（`terminal-reverse-handler.ts:105-152`）：
    /// </para>
    /// <list type="number">
    /// <item><b>running</b> —— 同 sessionId + 同 command + 还在跑（沉默窗口未到）：
    ///   attach，**不再敲命令**。模型要的是「那条命令现在怎么样了」，再敲一遍就是重复执行；</item>
    /// <item><b>idle</b> —— 同 sessionId + 同 command + 不处于 running（沉默够久，或被 Ctrl+C），
    ///   且 shell 还活着：**往同一个 shell 里重敲**。tab 复用，游标不动，
    ///   所以模型看到的 tail 是回显 + 新输出，不是上一轮的日志；</item>
    /// <item>其余情况（不同命令 / 不同 session / shell 已退出）→ 新开，由调用方走 `CreateWithCommandAsync`。</item>
    /// </list>
    /// <para>
    /// **不能只判 `Interrupted`**（此为 T-304 在 TS 侧己踩过的坑）：正常跑完的命令 `Interrupted`
    /// 也是 false，只判它会让 idle 分支永远不可达，复用只会 attach 到空回。
    /// </para>
    /// <para>
    /// 返回 `(session, reused, wasRunning)`：`session` 为 null 表示没命中任何复用分支；
    /// `reused` 只在命中时为 true（与 TS 一致：走新开那条路时回执里就是 `reused:false`）。
    /// </para>
    /// <para>
    /// **`wasRunning` 必须由这里给，调用方不能回头读活状态**（T-570 缺陷 2，
    /// 2026-12-03 真机取证）：idle 分支在下面 `SubmitCommandAsync` 之后
    /// `CommandRunning` 已经被置回 `true`，调用方再判它就会永远说「已 attach、没动它」，
    /// 而实际上刚刚重敲了一遍 —— 回执与行为不一致，会诱导模型下一轮做错判断。
    /// </para>
    /// </remarks>
    public async Task<(PtySession? Session, bool Reused, bool WasRunning)> TryReuseAsync(PtySessionSpec spec)
    {
        var command = spec.Command?.Trim();
        var owner = spec.SessionId;
        if (string.IsNullOrEmpty(command) || string.IsNullOrEmpty(owner)) return (null, false, false);

        PtySession? running = null;
        PtySession? idle = null;

        lock (_gate)
        {
            // 账本是共享可变状态：pty 泵线程会同时改 `CommandRunning`，所以取候选与后续判定
            // 都在这把锁里拿快照，锁外只做写入（写要 await，不能持锁）。
            foreach (var session in _registry.Sessions)
            {
                if (session.ExitCode is not null) continue;
                if (!string.Equals(session.SessionId, owner, StringComparison.Ordinal)) continue;
                if (!string.Equals(session.Command?.Trim(), command, StringComparison.Ordinal)) continue;

                if (IsCommandRunning(session))
                {
                    running = session;
                    break;
                }

                // T-573 刀 5：锚点退了，「出现锚点 ⇒ 跑完了」这个确定性信号也跟着没了，
                // 剩下唯一能问的就是沉默窗口。不处于 running 就是 idle 候选，包括两种情形：
                // 「跑完了且静默够久」与「Ctrl+C 打断」。
                //
                // `CommandRunning == null`（刚建会话、还没提交完）也归到这里，是**有意的**：
                // 宁可往这条 shell 重敲一次，也不为同一条命令再开一个 pty —— 后者正是
                // T-570 / T-567 里「同一条命令连发两次 → 两个不同 id」的病灶。
                idle ??= session;
            }
        }

        if (running is not null) return (running, true, true);
        if (idle is null) return (null, false, false);

        TerminalSessionRuntime? runtime;
        lock (_gate)
        {
            _runtimes.TryGetValue(idle.Id, out runtime);
        }

        // 账本里还在、句柄却没了 —— 那条会话已经名存实亡，不要往幽灵 shell 里敲命令。
        if (runtime is null) return (null, false, false);

        await runtime.SubmitCommandAsync(command!).ConfigureAwait(false);
        // 这里刚重敲过，`wasRunning` 必须是 false；不要回头读 `CommandRunning`（已变 true）。
        return (idle, true, false);
    }

    /// <summary>
    /// 这条会话里那条命令还在跑吗 —— **只看输出流之外的事实**（T-573 刀 5）。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 判据就三样：提交过（<c>CommandRunning == true</c>）、shell 还活着、且最后一次输出距今
    /// 不足 <see cref="CommandIdleQuietMs"/>。沉默够久就当它跑完了。
    /// </para>
    /// <para>
    /// **与旧判据的差别**：旧的是「输出里出现我们写的锚点」—— 确定性，但要求我们的参数进 shell；
    /// 新的是启发式，**长静默命令会被误判成已完成**（例如 <c>Start-Sleep 120</c>），
    /// 后果是同一个 tab 里把命令重敲一遍。这是为了「命令与反馈都原样」付的代价，不是疏忽。
    /// </para>
    /// <para>
    /// 缓释：<c>terminal/write</c> 回执里的 <c>note</c> 会明说这是启发式判定，让模型自己判断
    /// 要不要再发一次，而不是替它断言「已经跑完」。
    /// </para>
    /// </remarks>
    private bool IsCommandRunning(PtySession session)
    {        if (session.CommandRunning != true) return false;
        if (!session.IsRunning) return false;

        // 与注册表同一个时钟（`PtySessionRegistry._clock`）：`LastOutputAt` 是它写的，
        // 这里若用 `Environment.TickCount64` 就是两个时间基准相减，永远算不出正确差值。
        var quietFor = _registry.Now - session.LastOutputAt;
        return quietFor < CommandIdleQuietMs;
    }

    public bool TryGet(string id, out PtySession session) => _registry.TryGet(id, out session);

    /// <summary>
    /// 测试专用：把 <see cref="IsCommandRunning(PtySession)"/> 暴露给回归项目。
    /// </summary>
    /// <remarks>
    /// **不能改成读 `session.CommandRunning`** —— 那是个不会被自动改回 false 的惰性字段，
    /// T-573 刀 5 之后「跑完了没」的唯一答案是沉默窗口，测试必须问同一份判据，否则
    /// 它等的是一个永远不会变化的标志位，只会等到超时。
    /// </remarks>
    internal bool IsCommandRunningForTest(PtySession session) => IsCommandRunning(session);

    /// <summary>一个会话的对外记录，字段对着 TS 侧 `toSessionRecord(session, includeBuffer=false)`。</summary>
    internal static TerminalSessionRecord ToRecord(PtySession session) => new(
        session.Id,
        session.Shell,
        session.Cwd,
        session.Cols,
        session.Rows,
        session.CreatedAt,
        session.IsRunning,
        session.Title,
        session.SessionId,
        session.ProjectId,
        session.ExitCode,
        session.Owner);

    public IReadOnlyCollection<PtySession> Sessions => _registry.Sessions;

    public List<PtyOutputChunk>? Snapshot(string id) => _registry.Snapshot(id);

    /// <summary>
    /// 整段缓冲的文本形式（`terminal/get` · `terminal/list` 的 `buffer`）。
    /// 会话不在返回 null。
    /// </summary>
    /// <remarks>
    /// 逐片过**一个有状态的 Decoder** —— 理由同 <see cref="TerminalModule"/> 里的 read：
    /// 一个 UTF-8 多字节序列可能被劈在缓冲分片之间，逐片 `GetString` 会在裂口处多出 U+FFFD。
    /// </remarks>
    public string? SnapshotText(string id)
    {
        var chunks = _registry.Snapshot(id);
        if (chunks is null) return null;

        var decoder = Encoding.UTF8.GetDecoder();
        var text = new StringBuilder();
        foreach (var chunk in chunks)
        {
            var count = decoder.GetCharCount(chunk.Data, flush: false);
            if (count == 0) continue;
            var chars = new char[count];
            decoder.GetChars(chunk.Data, chars, flush: false);
            text.Append(chars);
        }

        return text.ToString();
    }

    public List<PtyOutputChunk>? ReadFresh(string id) => _registry.ReadFresh(id);

    public ValueTask<bool> WriteAsync(string id, string data, CancellationToken cancellationToken = default)
    {
        if (!TryGetRuntime(id, out var runtime)) return ValueTask.FromResult(false);
        return runtime.WriteAsync(data, cancellationToken);
    }

    /// <summary>
    /// 改尺寸。口径逐项照 TS 的 resize handler：先 clamp 到最小值、**同尺寸就不碰 pty**、
    /// 不在的会话明确回 NotFound（而不是默默当作成功）。
    /// </summary>
    public TerminalResizeResult Resize(string id, int cols, int rows)
    {
        if (!TryGet(id, out var session))
        {
            return new TerminalResizeResult(false, false, "Terminal not found");
        }

        var clampedCols = Math.Max(PtySessionRegistry.MinCols, cols);
        var clampedRows = Math.Max(PtySessionRegistry.MinRows, rows);
        if (clampedCols == session.Cols && clampedRows == session.Rows)
        {
            return new TerminalResizeResult(true, true, null);
        }

        // 会话记录跟着改：`terminal/list` 回的是「现在的尺寸」，不是建会话时的那个。
        session.Resize(clampedCols, clampedRows);
        if (TryGetRuntime(id, out var runtime)) runtime.Resize(clampedCols, clampedRows);
        return new TerminalResizeResult(true, false, null);
    }

    /// <summary>关掉会话：杀进程、摘句柄。会话记录留着供回读（120 秒后由注册表回收）。</summary>
    public async Task<bool> KillAsync(string id)
    {
        TerminalSessionRuntime? runtime;
        lock (_gate)
        {
            _runtimes.Remove(id, out runtime);
        }

        if (runtime is not null) await runtime.DisposeAsync().ConfigureAwait(false);

        // 没有句柄（已经自然退出并回收）时也算「关掉了」—— 幂等。
        return _registry.TryGet(id, out _);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;

        TerminalSessionRuntime[] runtimes;
        lock (_gate)
        {
            runtimes = [.. _runtimes.Values];
            _runtimes.Clear();
        }

        foreach (var runtime in runtimes)
        {
            await runtime.DisposeAsync().ConfigureAwait(false);
        }
    }

    private bool TryGetRuntime(string id, out TerminalSessionRuntime runtime)
    {
        lock (_gate)
        {
            return _runtimes.TryGetValue(id, out runtime!);
        }
    }

    /// <summary>
    /// 会话自然退出后摘句柄。
    /// </summary>
    /// <remarks>
    /// 这里**绝不能**直接 `await runtime.DisposeAsync()`：那是泵自己的回调，
    /// 而 `DisposeAsync` 会 await 泵 —— 在泵里 await 自己就是死锁。所以丢给线程池，
    /// 泵返回后它自然就完成了。
    /// </remarks>
    private void OnSessionExited(TerminalSessionRuntime runtime)
    {
        lock (_gate)
        {
            if (_runtimes.TryGetValue(runtime.SessionId, out var live) && ReferenceEquals(live, runtime))
            {
                _runtimes.Remove(runtime.SessionId);
            }
        }

        _ = Task.Run(async () => await runtime.DisposeAsync().ConfigureAwait(false));
    }

}
