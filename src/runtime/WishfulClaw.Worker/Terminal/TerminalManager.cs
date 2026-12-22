using System.Text;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Worker.Terminal;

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
/// **惰性**：没有请求进来就一个 shell 都不起。T-632 起旧的 Node 后端已整条下架，
/// 壳侧的 `terminal:*` 全部走这条 worker 路。
/// </para>
/// </remarks>
public sealed class TerminalManager : IAsyncDisposable
{
    /// <summary>与 TS `INITIAL_OUTPUT_WAIT_MS` 同值（120 ms）。</summary>
    private const int InitialOutputWaitMs = 120;

    /// <summary>与 TS `COMMAND_SUBMIT_DELAY_MS` 同值（250 ms）：等首屏落地再敲命令。</summary>
    private const int CommandSubmitDelayMs = 250;

    private readonly PtySessionRegistry _registry;
    private readonly TerminalWatchRegistry _watches;
    private readonly Dictionary<string, TerminalSessionRuntime> _runtimes = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private int _disposed;

    public TerminalManager(TimeProvider? timeProvider = null)
    {
        _watches = new TerminalWatchRegistry(ReadWatchSnapshot, timeProvider);
        _registry = new PtySessionRegistry(onSessionRemoved: OnSessionRemoved);
    }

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
        var runtime = new TerminalSessionRuntime(
            _registry,
            session,
            context.ForBackgroundOperation(),
            OnSessionExited,
            OnSessionOutput,
            exitCode => OnSessionExit(session.Id, exitCode));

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

    public bool TryGet(string id, out PtySession session) => _registry.TryGet(id, out session);

    /// <summary>
    /// 一个会话的对外记录，字段对着 TS 侧 `toSessionRecord(session, includeBuffer=false)`。
    /// </summary>
    /// <remarks>
    /// T-584（2026-12-04）：原来最后一项是 `CommandRunning` —— 一个靠沉默窗口猜出来的
    /// 「命令还在跑吗」。它写进记录后既被模型读去选分支，也会在猜错时直接让命令多跑一遍，
    /// 所以整套退役（连同 `IsCommandRunning` / `CommandRunningOf` / 常量 `CommandIdleQuietMs`）。
    /// 模型要看命令有没有结束，看 `read` 的尾部输出 —— 那是 shell 自己说的，不是我们猜的。
    /// </remarks>
    internal TerminalSessionRecord ToRecord(PtySession session) => new(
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
        session.Owner,
        null);

    public IReadOnlyCollection<PtySession> Sessions => _registry.Sessions;

    public List<PtyOutputChunk>? Snapshot(string id) => _registry.Snapshot(id);

    /// <summary>T-656：登记一次性结束通知，登记后立即返回，不阻塞本轮。</summary>
    public TerminalWatchResult Watch(string id, string until, int? idleMs, IWorkerRequestContext context)
    {
        var normalized = until.Trim().ToLowerInvariant();
        if (normalized is not ("exit" or "idle"))
        {
            return new TerminalWatchResult(false, id, normalized, null, false, "until must be 'exit' or 'idle'");
        }

        if (normalized == "idle"
            && idleMs is < TerminalWatchLimits.MinIdleMs or > TerminalWatchLimits.MaxIdleMs)
        {
            return new TerminalWatchResult(
                false,
                id,
                normalized,
                null,
                false,
                $"idleMs must be between {TerminalWatchLimits.MinIdleMs} and {TerminalWatchLimits.MaxIdleMs}");
        }

        if (!_registry.TryGet(id, out var session))
        {
            return new TerminalWatchResult(false, id, normalized, null, false, "Terminal not found");
        }

        if (!session.IsRunning)
        {
            return new TerminalWatchResult(false, id, normalized, null, false, "Terminal already exited");
        }

        return _watches.Register(session, normalized, idleMs, context);
    }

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
        return chunks is null ? null : DecodeChunks(chunks);
    }

    public List<PtyOutputChunk>? ReadFresh(string id) => _registry.ReadFresh(id);

    public ValueTask<bool> WriteAsync(string id, string data, CancellationToken cancellationToken = default)
    {
        if (!TryGetRuntime(id, out var runtime)) return ValueTask.FromResult(false);
        return runtime.WriteAsync(data, cancellationToken);
    }

    /// <summary>
    /// `terminal/start` 带 `terminalId` 时走这里：往**已经在账本里的** tab 敲一条命令。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 走的是和新建 tab 完全同一份提交逻辑（<see cref="TerminalSessionRuntime.SubmitCommandAsync"/>），
    /// 不另写一条 —— 否则「游标 / 写入成败」两样一定有一条会忘。
    /// （T-584 之后「沉默窗口」那一项已退役，这条理由不变。）
    /// </para>
    /// <para>
    /// 与 TS 侧 `submitTerminalCommand` 同口径：找不到、shell 已退出、写入失败都回 false，
    /// 由调用方如实报错，**不静默新建**。
    /// </para>
    /// </remarks>
    public async Task<bool> SubmitIntoAsync(string id, string command, CancellationToken cancellationToken = default)
    {
        if (!TryGet(id, out var session) || !session.IsRunning) return false;

        TerminalSessionRuntime? runtime;
        lock (_gate)
        {
            _runtimes.TryGetValue(id, out runtime);
        }

        if (runtime is null) return false;

        cancellationToken.ThrowIfCancellationRequested();
        // T-584：返回值就是「写进去了没有」这个确定事实；不再是猜「命令还在跑」的那个惰性位。
        return await runtime.SubmitCommandAsync(command).ConfigureAwait(false);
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
    public async Task<bool> KillAsync(string id, string reason = TerminalTaskEndReasons.Closed)
    {
        TerminalSessionRuntime? runtime;
        Task watchTask;
        lock (_gate)
        {
            _runtimes.Remove(id, out runtime);
            var snapshot = _registry.TryGet(id, out var session) ? BuildWatchSnapshot(session) : null;
            watchTask = _watches.NotifyEndAsync(id, reason, snapshot);
        }

        if (runtime is not null) await runtime.DisposeAsync().ConfigureAwait(false);
        await watchTask.ConfigureAwait(false);

        // 没有句柄（已经自然退出并回收）时也算「关掉了」—— 幂等。
        return _registry.TryGet(id, out _);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _watches.Dispose();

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

    private void OnSessionOutput(string id) => _watches.NotifyOutput(id);

    private Task OnSessionExit(string id, int exitCode) => _watches.NotifyExitAsync(id, exitCode);

    private void OnSessionRemoved(PtySession session)
    {
        _ = _watches.NotifyEndAsync(
            session.Id,
            TerminalTaskEndReasons.Closed,
            BuildWatchSnapshot(session),
            session.ExitCode);
    }

    private TerminalWatchSnapshot? ReadWatchSnapshot(string id)
        => _registry.TryGet(id, out var session) ? BuildWatchSnapshot(session) : null;

    private static TerminalWatchSnapshot BuildWatchSnapshot(PtySession session) => new(
        session.SessionId,
        session.Title,
        session.ExitCode,
        DecodeChunks(session.Output.Snapshot()));

    private static string DecodeChunks(List<PtyOutputChunk> chunks)
    {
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

}
