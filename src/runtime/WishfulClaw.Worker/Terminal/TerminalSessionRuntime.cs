using System.Text;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// 一个终端会话的运行时状态：pty 句柄、解码器、首屏信号、事件序列化。
/// </summary>
/// <remarks>
/// <para>
/// 从 <see cref="TerminalManager"/> 里搬出来的（2026-12-03，刀 2c 给 manager 加完
/// `CreateWithCommandAsync` 后它跨过 500 行门禁）：这一块是**泵**——pty 线程直接进
/// `HandleOutputAsync`，与「谁建会话、谁分配配额、谁记账」是两种寿命。
/// 搬出来之后 manager 只留门面与会话表，泵自己一个文件。
/// </para>
/// <para>
/// 解码器是**有状态**的（`Decoder` 而不是 `Encoding.GetString`）：pty 的一次 read 可以把
/// 一个 UTF-8 多字节序列劈在两片里，逐片 `GetString` 会在每个裂口产出一个 U+FFFD。
/// 缓冲里存的仍是原始字节（刀 2a 的口径不变），这个解码器**只服务事件文本**。
/// </para>
/// </remarks>
internal sealed class TerminalSessionRuntime : IAsyncDisposable
{
    private readonly PtySessionRegistry _registry;
    private readonly PtySession _session;
    private readonly IWorkerRequestContext _context;
    private readonly Action<TerminalSessionRuntime> _onExited;
    private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
    private readonly TaskCompletionSource _firstOutput = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private Task _submitTask = Task.CompletedTask;
    private PtyBackend? _backend;
    private int _eventsDegraded;
    private int _disposed;

    public TerminalSessionRuntime(
        PtySessionRegistry registry,
        PtySession session,
        IWorkerRequestContext context,
        Action<TerminalSessionRuntime> onExited)
    {
        _registry = registry;
        _session = session;
        _context = context;
        _onExited = onExited;
    }

    public void Attach(PtyBackend backend) => _backend = backend;

    public string SessionId => _session.Id;

    /// <summary>推 `terminal:created`（渲染层靠它先建 tab，与回包先到后到都能容忍）。</summary>
    /// <remarks>
    /// 这里用 `TerminalManager.ToRecord` 就会跨到 Modules 命名空间（反向依赖）；
    /// 而建会话这一刻 `commandRunning` 本来就是 `null`（还没写任何命令），
    /// 所以直接拼记录，与两个 handler 的结果一字不差。
    /// </remarks>
    public Task EmitCreatedAsync()
        => EmitAsync(
            "terminal:created",
            new TerminalSessionRecord(
                _session.Id,
                _session.Shell,
                _session.Cwd,
                _session.Cols,
                _session.Rows,
                _session.CreatedAt,
                _session.IsRunning,
                _session.Title,
                _session.SessionId,
                _session.ProjectId,
                _session.ExitCode,
                _session.Owner),
            WishfulClawJsonContext.Default.TerminalSessionRecord).AsTask();

    public async ValueTask HandleOutputAsync(ReadOnlyMemory<byte> data)
    {
        var span = data.Span;
        var chunk = _registry.AppendOutput(_session.Id, span);
        if (chunk is null) return;

        if (!_firstOutput.Task.IsCompleted) _firstOutput.TrySetResult();

        var text = Decode(span);
        if (text.Length == 0) return;

        // T-573 刀 5：这里原本有一道「输出里出现我们写的锚点 ⇒ 命令结束」。
        // 锚点已不再写进 shell（参数不进文本），判据改在输出流之外：
        // 沉默窗口 + shell 存活，见 `TerminalManager.IsCommandRunning`。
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

    public async ValueTask<bool> WriteAsync(string data, CancellationToken cancellationToken)
    {
        var backend = _backend;
        if (backend is null || string.IsNullOrEmpty(data)) return false;

        try
        {
            await _writeLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (ObjectDisposedException)
        {
            // 会话已经被 kill 掉，写锁跟着释放了。静默丢一次输入，不把异常抛回 IPC。
            return false;
        }

        try
        {
            await backend.WriteAsync(data, cancellationToken).ConfigureAwait(false);

            // Ctrl+C 的含义在会话层就是已定的：不管它取消的是一条在跑的命令还是一行空提示，
            // 之后都没有命令在跑。而任何其他按键都意味着「用户把 tab 拿回去了」，标记要摘掉。
            // 与 TS 侧 `writeTerminalSession` 的 `session.interrupted = data.includes(INTERRUPT_CHAR)` 同口径。
            _session.Interrupted = data.Contains('\u0003');
            
            // T-568：Ctrl+C 之后那条命令确实不跑了 —— 直接落定，不必等锚点
            // （被中断的命令很可能永远打不出锚点）。这正是 TS T-304 的 idle 分支所靠的信号。
            if (_session.Interrupted) _session.CommandRunning = false;
            return true;
        }
        catch (Exception ex)
        {
            WorkerLog.Debug($"terminal write failed id={_session.Id} error={ex.GetType().Name}: {ex.Message}");
            return false;
        }
        finally
        {
            try
            {
                _writeLock.Release();
            }
            catch (ObjectDisposedException)
            {
                // 同上：dispose 与释放赛跑，不当事。
            }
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
    /// <remarks>
    /// T-568：包锚点、记账都在这里 —— 建会话时的首跑与复用时的重敲走同一份，
    /// 两条入口各写一份迟早会有一边忘了记 <c>CommandRunning</c>（那正是旧行为的形状）。
    /// </remarks>
    public async Task SubmitInitialCommandAsync(string command, TimeSpan initialWait, TimeSpan submitDelay)
    {
        try
        {
            await Task.WhenAny(_firstOutput.Task, Task.Delay(initialWait)).ConfigureAwait(false);
            await Task.Delay(submitDelay).ConfigureAwait(false);
            await SubmitCommandAsync(command).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"terminal initial command failed id={_session.Id} error={ex.GetType().Name}: {ex.Message}");
        }
    }

    /// <summary>
    /// 往 shell 里敲一条命令（就是命令原文，不加任何东西），并记下「它现在在跑」。
    /// </summary>
    /// <remarks>
    /// <para>
    /// T-573 刀 5（2026-12-03 16:12）：原来这里会包一层 `__WC_DONE_` 锚点，靠输出里出现它来
    /// 精确判定「跑完了」。代价是那个锚点是我们自己的参数，却进了 shell 的回显与输出，
    /// 而一旦折行重绘，事后剔除并不可靠。老大定的口径是「命令与反馈都原样，参数不进文本」，
    /// 所以现在写下去的就是命令原文。
    /// </para>
    /// <para>
    /// 完成判据因此移到输出流之外：<see cref="PtySession.LastOutputAt"/> 由泵线程刷新，
    /// 它只用于回执里的 `commandRunning` 提示（启发式，见 <see cref="TerminalManager.CommandRunningOf"/>）；
    /// 是否复用同一个 tab 由调用方显式给 `terminalId` 决定，不猜（T-573 刀 6）。
    /// </para>
    /// </remarks>
    public async Task SubmitCommandAsync(string command)
    {
        _session.LastWrittenLine = command;
        _session.Interrupted = false;

        var written = await WriteAsync(command + "\r", CancellationToken.None).ConfigureAwait(false);

        // 写入失败（会话已经 dispose）不谎报「在跑」—— 否则下一次 start 会 attach 到一个死 tab。
        _session.CommandRunning = written ? true : null;

        // T-573 刀 5：完成判据改看「最后一次输出距今多久」，而刚敲下去的那一瞬还没有新输出。
        // 不把这里刷成当下，刚提交的命令会立刻满足「已经静默很久」⇒ 被当成跑完了 ⇒ 复用分支重敲一遍。
        if (written) _registry.Touch(_session.Id);
    }

    /// <summary>
    /// 起一次「建会话时顺便敲命令」，并把这一趟的任务留给需要等它的人
    /// （`terminal/start` 要拿到提交之后的第一屏，才不至于回一个空 tail）。
    /// </summary>
    public Task StartInitialCommand(string command, TimeSpan initialWait, TimeSpan submitDelay)
    {
        var task = SubmitInitialCommandAsync(command, initialWait, submitDelay);
        Volatile.Write(ref _submitTask, task);
        return task;
    }

    /// <summary>建会话时那趟命令提交；没提交过就是已完成的任务。</summary>
    public Task SubmitTask => Volatile.Read(ref _submitTask);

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
