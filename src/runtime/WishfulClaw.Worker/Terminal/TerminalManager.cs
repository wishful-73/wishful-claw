using System.Text;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Worker.Terminal;

/// <summary>`terminal:output` 的载荷：与 TS 侧 <c>TerminalOutputEvent</c> 同名同义。</summary>
public sealed record TerminalOutputEvent(string Id, string Data, long Seq);

/// <summary>`terminal:exit` 的载荷。C# 侧没有信号概念（ConPTY 只给退出码），`signal` 恒缺省。</summary>
public sealed record TerminalExitEvent(string Id, int ExitCode);

/// <summary>一个会话的对外记录，字段对着 TS 侧 <c>toSessionRecord</c>。</summary>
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
    int? ExitCode);

/// <summary>`terminal/get` / `terminal/read` 回的一小段输出。</summary>
public sealed record TerminalChunkRecord(long Seq, string Data);

/// <summary>`terminal/read` 的返回：只含「上次读过之后」的新输出。</summary>
public sealed record TerminalReadResult(string Id, IReadOnlyList<TerminalChunkRecord> Chunks);

/// <summary>`terminal/list` 的返回。</summary>
public sealed record TerminalListResult(IReadOnlyList<TerminalSessionRecord> Sessions);

/// <summary>
/// `terminal/create` / `terminal/get` 的返回。失败时 `session` 为空、`error` 带原因 ——
/// 与 TS 侧「返回 `{ error }` 而不是抛」一致，调用方要把它变成一句给用户看的话。
/// </summary>
public sealed record TerminalSessionResult(TerminalSessionRecord? Session, string? Error);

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

    private readonly PtySessionRegistry _registry = new();
    private readonly Dictionary<string, SessionRuntime> _runtimes = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private int _disposed;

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

        var session = _registry.TryCreate(spec, out error);
        if (session is null) return null;

        // 事件要活过这次请求（输出是异步来的），所以取一份背景上下文 ——
        // 它的 CancellationToken 绑的是**连接**，不是请求，连接断了才会取消。
        var runtime = new SessionRuntime(_registry, session, context.ForBackgroundOperation(), OnSessionExited);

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

        WorkerLog.Info(
            $"terminal session created id={session.Id} pid={backend.ProcessId} shell={session.Shell} " +
            $"size={session.Cols}x{session.Rows}");

        if (!string.IsNullOrWhiteSpace(spec.Command))
        {
            _ = runtime.SubmitInitialCommandAsync(
                spec.Command,
                TimeSpan.FromMilliseconds(InitialOutputWaitMs),
                TimeSpan.FromMilliseconds(CommandSubmitDelayMs));
        }

        return session;
    }

    public bool TryGet(string id, out PtySession session) => _registry.TryGet(id, out session);

    public IReadOnlyCollection<PtySession> Sessions => _registry.Sessions;

    public List<PtyOutputChunk>? Snapshot(string id) => _registry.Snapshot(id);

    public List<PtyOutputChunk>? ReadFresh(string id) => _registry.ReadFresh(id);

    public ValueTask WriteAsync(string id, string data, CancellationToken cancellationToken = default)
    {
        if (!TryGetRuntime(id, out var runtime)) return ValueTask.CompletedTask;
        return runtime.WriteAsync(data, cancellationToken);
    }

    public void Resize(string id, int cols, int rows)
    {
        if (TryGet(id, out var session) && cols >= PtySessionRegistry.MinCols && rows >= PtySessionRegistry.MinRows)
        {
            // 会话记录跟着改：`terminal/list` 回的是「现在的尺寸」，不是建会话时的那个。
            session.Resize(cols, rows);
        }

        if (TryGetRuntime(id, out var runtime)) runtime.Resize(cols, rows);
    }

    /// <summary>关掉会话：杀进程、摘句柄。会话记录留着供回读（120 秒后由注册表回收）。</summary>
    public async Task<bool> KillAsync(string id)
    {
        SessionRuntime? runtime;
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

        SessionRuntime[] runtimes;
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

    private bool TryGetRuntime(string id, out SessionRuntime runtime)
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
    private void OnSessionExited(SessionRuntime runtime)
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

    /// <summary>
    /// 一个会话的运行时状态：pty 句柄、解码器、首屏信号、事件序列化。
    /// </summary>
    /// <remarks>
    /// 解码器是**有状态**的（`Decoder` 而不是 `Encoding.GetString`）：pty 的一次 read 可以把
    /// 一个 UTF-8 多字节序列劈在两片里，逐片 `GetString` 会在每个裂口产出一个 U+FFFD。
    /// 缓冲里存的仍是原始字节（刀 2a 的口径不变），这个解码器**只服务事件文本**。
    /// </remarks>
    private sealed class SessionRuntime : IAsyncDisposable
    {
        private readonly PtySessionRegistry _registry;
        private readonly PtySession _session;
        private readonly IWorkerRequestContext _context;
        private readonly Action<SessionRuntime> _onExited;
        private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
        private readonly TaskCompletionSource _firstOutput = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly SemaphoreSlim _writeLock = new(1, 1);
        private PtyBackend? _backend;
        private int _eventsDegraded;
        private int _disposed;

        public SessionRuntime(
            PtySessionRegistry registry,
            PtySession session,
            IWorkerRequestContext context,
            Action<SessionRuntime> onExited)
        {
            _registry = registry;
            _session = session;
            _context = context;
            _onExited = onExited;
        }

        public void Attach(PtyBackend backend) => _backend = backend;

        public string SessionId => _session.Id;

        public async ValueTask HandleOutputAsync(ReadOnlyMemory<byte> data)
        {
            var span = data.Span;
            var chunk = _registry.AppendOutput(_session.Id, span);
            if (chunk is null) return;

            if (!_firstOutput.Task.IsCompleted) _firstOutput.TrySetResult();

            var text = Decode(span);
            if (text.Length == 0) return;

            await EmitAsync(
                "terminal:output",
                new TerminalOutputEvent(_session.Id, text, chunk.Seq),
                WishfulClawJsonContext.Default.TerminalOutputEvent).ConfigureAwait(false);
        }

        public async ValueTask HandleExitAsync(int exitCode)
        {
            var marked = _registry.MarkExited(_session.Id, exitCode);
            if (exitCode != 0 && !_session.Interrupted)
            {
                WorkerLog.Info($"terminal session exited id={_session.Id} exitCode={exitCode}");
            }

            if (marked)
            {
                await EmitAsync(
                    "terminal:exit",
                    new TerminalExitEvent(_session.Id, exitCode),
                    WishfulClawJsonContext.Default.TerminalExitEvent).ConfigureAwait(false);
            }

            _onExited(this);
        }

        public async ValueTask WriteAsync(string data, CancellationToken cancellationToken)
        {
            var backend = _backend;
            if (backend is null || string.IsNullOrEmpty(data)) return;

            await _writeLock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                await backend.WriteAsync(data, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                WorkerLog.Debug($"terminal write failed id={_session.Id} error={ex.GetType().Name}: {ex.Message}");
            }
            finally
            {
                _writeLock.Release();
            }
        }

        public void Resize(int cols, int rows)
        {
            try
            {
                _backend?.Resize(cols, rows);
            }
            catch (Exception ex)
            {
                WorkerLog.Debug($"terminal resize failed id={_session.Id} error={ex.GetType().Name}: {ex.Message}");
            }
        }

        /// <summary>
        /// `command` 参数：等首屏（最多 <paramref name="initialWait"/>）再等 <paramref name="submitDelay"/>，
        /// 然后敲进去。延迟不是玄学 —— TS 侧注释写得很清楚：立刻敲会把 `npm run dev` 打成 `pm run dev`
        /// （首字符落在 shell 还没接管 stdin 的那一瞬间）。
        /// </summary>
        public async Task SubmitInitialCommandAsync(string command, TimeSpan initialWait, TimeSpan submitDelay)
        {
            try
            {
                await Task.WhenAny(_firstOutput.Task, Task.Delay(initialWait)).ConfigureAwait(false);
                await Task.Delay(submitDelay).ConfigureAwait(false);
                await WriteAsync(command + "\r", CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                WorkerLog.Warn($"terminal initial command failed id={_session.Id} error={ex.GetType().Name}: {ex.Message}");
            }
        }

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;

            _firstOutput.TrySetResult();
            if (_backend is not null) await _backend.DisposeAsync().ConfigureAwait(false);
            _writeLock.Dispose();
        }

        private string Decode(ReadOnlySpan<byte> bytes)
        {
            var count = _decoder.GetCharCount(bytes, flush: false);
            if (count == 0) return string.Empty;

            var chars = new char[count];
            _decoder.GetChars(bytes, chars, flush: false);
            return new string(chars);
        }

        /// <summary>
        /// 发一条反向帧。<b>绝不让它把泵打断</b>：连接断了/超时了就把这条会话标成「事件降级」，
        /// 之后只记账不发事件 —— 缓冲里还留着全文，消费方仍能用 `terminal/read` 取回来。
        /// </summary>
        private async ValueTask EmitAsync<T>(string eventName, T payload, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> typeInfo)
        {
            if (Volatile.Read(ref _eventsDegraded) != 0) return;

            try
            {
                await _context.EmitEventAsync(eventName, payload, typeInfo).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                if (Interlocked.Exchange(ref _eventsDegraded, 1) == 0)
                {
                    WorkerLog.Warn(
                        $"terminal event channel dropped id={_session.Id} event={eventName} " +
                        $"error={ex.GetType().Name}: {ex.Message}; buffering continues");
                }
            }
        }

        // 注册表是共享可变状态，而这里是泵线程 —— 走注册表的加锁版本。
    }
}
