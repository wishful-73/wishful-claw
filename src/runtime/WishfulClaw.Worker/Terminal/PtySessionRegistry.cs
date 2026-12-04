namespace WishfulClaw.Worker.Terminal;

/// <summary>建会话的入参。字段对着 TS 侧 `CreateTerminalSessionArgs`，多一个都不加。</summary>
/// <param name="Owner">
/// 谁开的这个 tab（T-569）：<c>agent</c> = agent 的 `Terminal` 工具（`terminal/start`），
/// <c>user</c> = 渲染层 dock 新建（`terminal/create`）。
/// </param>
/// <remarks>
/// `Owner` 是**唯一多出来的那个字段**，而它不是猜的 —— 两条建会话入口在 handler 层就是两个不同方法
/// （<c>TerminalModule.TerminalStart</c> / <c>TerminalModule.TerminalCreate</c>），所以它是已知事实。
/// 默认空：TS 那条 `terminal/create` 不传，但它的 handler 会补成 <c>user</c>。
/// </remarks>
public sealed record PtySessionSpec(
    string Shell,
    string Cwd,
    int Cols = 80,
    int Rows = 24,
    string? Title = null,
    string? Command = null,
    string? SessionId = null,
    string? ProjectId = null,
    string? Owner = null);

/// <summary>
/// 一个终端会话的**账本**部分：元数据 + 输出缓冲 + agent 的读取游标。
/// </summary>
/// <remarks>
/// 这里刻意**没有** pty 句柄、没有 `signalFirstOutput`、没有哨兵字段 —— 刀 2a 只做会话与缓冲
/// （见 `docs/plans/t3-iter-15/design/t539-blade2-pty-sessions.md` §四：哨兵解析留在 TS 侧的
/// `terminal-sentinel.ts` 一份，C# 再写一份就成三份，必然漂移）。
/// 句柄与生命周期在刀 2b 接进 worker 命令表时才加。
/// </remarks>
public sealed class PtySession
{
    internal PtySession(string id, PtySessionSpec spec, long createdAt)
    {
        Id = id;
        Shell = spec.Shell;
        Cwd = spec.Cwd;
        Cols = spec.Cols;
        Rows = spec.Rows;
        Title = spec.Title ?? string.Empty;
        Command = spec.Command;
        SessionId = spec.SessionId;
        ProjectId = spec.ProjectId;
        Owner = TerminalOwners.Normalize(spec.Owner);
        CreatedAt = createdAt;
    }

    public string Id { get; }

    public string Shell { get; }

    public string Cwd { get; }

    public int Cols { get; private set; }

    public int Rows { get; private set; }

    public long CreatedAt { get; }

    public string Title { get; }

    public string? Command { get; }

    public string? SessionId { get; }

    public string? ProjectId { get; }

    /// <summary>
    /// 谁开的这个 tab（T-569）：见 <see cref="TerminalOwners"/>。
    /// </summary>
    public string Owner { get; }

    public int? ExitCode { get; internal set; }

    public long? ExitedAt { get; internal set; }

    public bool Interrupted { get; internal set; }

    /// <summary>
    /// 上一次交给 shell 的那条命令**还在跑吗**（T-568）。
    /// </summary>
    /// <remarks>
    /// <summary>
    /// 三态：<c>true</c> 提交过且没判到结束、<c>false</c> 已判到结束或被 Ctrl+C、
    /// <c>null</c> 从未提交过命令。
    /// 与 TS `TerminalSession.commandRunning` 同一语义 —— 它的取值决定 `terminal/start`
    /// 走「attach 正在跑的」还是「往空闲 shell 里重敲」。
    /// </remarks>
    public bool? CommandRunning { get; internal set; }

    /// <summary>
    /// 上一次这个 shell 吐出任何东西的时刻（毫秒，由泵线程刷新）—— 完成判据的唯一依据。
    /// </summary>
    /// <remarks>
    /// <para>
    /// T-573 刀 5（2026-12-03 16:12）：原来靠输出里出现我们写的 `__WC_DONE_` 锚点判定命令结束。
    /// 锚点是我们自己的参数，写进 shell 就会出现在回显与输出里，事后剔除折行重绘那一类并不可靠。
    /// </para>
    /// <para>
    /// 现在判据**在文本之外**：「写下去之后沉默够久、shell 还活着」⇒ 大概率跑完了。
    /// 这是启发式，长静默命令（`Start-Sleep 120`）会被误判 —— 代价与缓释写在与它的
    /// 使用处 <see cref="TerminalManager.CommandRunningOf"/> 的注释里。
    /// </para>
    /// </remarks>
    public long LastOutputAt { get; internal set; }

    /// <summary>
    /// 上一次写进 shell 的**原样文本**。
    /// </summary>
    /// <remarks>
    /// T-571 时为「排掉回显行」加的（拿它做等值比对）。T-573 刀 5 之后锚点不再写进 shell，
    /// 回显与真实输出一样原样返回，没有任何剔除动作，所以它现在只是记账用的诊断信息。
    /// 留着是因为排查「命令到底写进去没有」时是唯一线索，不参与任何文本处理。
    /// </remarks>
    public string? LastWrittenLine { get; internal set; }

    public PtyOutputBuffer Output { get; } = new();

    /// <summary>
    /// 已经交给 agent 的最高 seq。`ReadFresh` 只回这之后的分片 —— 第二次读是新输出，
    /// 不是把整段缓冲再讲一遍（TS 侧 `lastReadSeq` 的同一件事）。
    /// </summary>
    public long LastReadSeq { get; internal set; }

    public bool IsRunning => ExitCode is null;

    /// <summary>
    /// 改尺寸。刀 2b 起会话存活期内会被反复 resize（拖窗口），而 `terminal/list` 回的是「现在的尺寸」。
    /// </summary>
    internal void Resize(int cols, int rows)
    {
        Cols = cols;
        Rows = rows;
    }
}

/// <summary>
/// 终端会话表：建 / 删 / 配额 / 过期回收 / 输出追加与增量读取。
/// </summary>
/// <remarks>
/// <para>
/// **刀 2a 的阶段边界：这张表还没有接线。** worker 的命令表里没有它，壳也调不到它，
/// 现网跑的仍是 sidecar 里那份 node-pty 实现。刻意如此 —— 这是双轨里唯一能在本机单测的一段，
/// 先把口径钉死（`tests/WishfulClaw.TerminalPtyRegistryRegressionTests`），
/// 再在 2b 里接 `terminal.*` 命令。
/// </para>
/// <para>
/// 时间与 id 都是注入的（`clock` / `idFactory`）：「退出 120 秒后回收」这条如果不注入时钟，
/// 测试就只能 `Thread.Sleep(120_000)` 或者干脆不测 —— 那种测试最后一定被删掉。
/// </para>
/// </remarks>
public sealed class PtySessionRegistry
{
    /// <summary>与 TS `MAX_ACTIVE_SESSIONS` 同值。</summary>
    public const int MaxActiveSessions = 32;

    /// <summary>与 TS `EXITED_SESSION_RETENTION_MS` 同值：退出的会话留 2 分钟供回读。</summary>
    public const long ExitedSessionRetentionMs = 120_000;

    /// <summary>与 TS `MIN_COLS` / `MIN_ROWS` 同值。</summary>
    public const int MinCols = 20;

    public const int MinRows = 5;

    private readonly Dictionary<string, PtySession> _sessions = new(StringComparer.Ordinal);
    private readonly Func<long> _clock;
    private readonly Func<string> _idFactory;

    /// <summary>
    /// 一把锁护住整张表与每个会话的缓冲。
    /// </summary>
    /// <remarks>
    /// 刀 2a 里这张表只有 IPC 请求线程碰，天然串行；刀 2b 起多了 **pty 泵线程**
    /// （append）与任意请求线程（read/list/kill）并发。不加锁的话 `List&lt;PtyOutputChunk&gt;`
    /// 会在扩容瞬间被读到半个数组 —— 表现是「偶尔丢一片输出」，极难归因到终端。
    /// </remarks>
    private readonly object _gate = new();

    public PtySessionRegistry(Func<long>? clock = null, Func<string>? idFactory = null)
    {
        _clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        _idFactory = idFactory ?? (() => $"term-{Guid.NewGuid():D}");
    }

    /// <summary>
    /// 注册表的时钟读数（毫秒）。
    /// </summary>
    /// <remarks>
    /// T-573 刀 5：沉默窗口判据需要**与 `LastOutputAt` 同一个时间基准**。
    /// 测试里注入了固定时钟，这里如果让对方自己用 `DateTimeOffset.UtcNow` 就会两个基准相减。
    /// </remarks>
    internal long Now => _clock();

    public int Count
    {
        get
        {
            lock (_gate) return _sessions.Count;
        }
    }

    /// <summary>还在跑的会话数（配额判据；退出的不占额）。</summary>
    public int ActiveCount
    {
        get
        {
            lock (_gate)
            {
                var active = 0;
                foreach (var session in _sessions.Values)
                {
                    if (session.IsRunning) active += 1;
                }

                return active;
            }
        }
    }

    public IReadOnlyCollection<PtySession> Sessions
    {
        get
        {
            lock (_gate) return [.. _sessions.Values];
        }
    }

    /// <summary>
    /// 建一个会话。配额满时返回 null 并把原因写进 <paramref name="error"/>，
    /// 与 TS 侧「返回 `{ error }` 而不是抛」一致 —— 调用方要把它变成一条给用户看的话。
    /// </summary>
    public PtySession? TryCreate(PtySessionSpec spec, out string? error)
    {
        lock (_gate)
        {
            PruneExpiredExitedLocked();

            if (ActiveCountLocked() >= MaxActiveSessions)
            {
                error = $"Terminal session quota exceeded ({MaxActiveSessions} active sessions).";
                return null;
            }

            var normalized = spec with
            {
                Shell = spec.Shell ?? string.Empty,
                Cwd = spec.Cwd ?? string.Empty,
                Cols = Math.Max(MinCols, spec.Cols),
                Rows = Math.Max(MinRows, spec.Rows),
                Title = ResolveTitleLocked(spec),
                Command = string.IsNullOrWhiteSpace(spec.Command) ? null : spec.Command.Trim(),
            };

            var session = new PtySession(_idFactory(), normalized, _clock());
            _sessions[session.Id] = session;
            error = null;
            return session;
        }
    }

    public bool TryGet(string id, out PtySession session)
    {
        lock (_gate) return _sessions.TryGetValue(id, out session!);
    }

    /// <summary>
    /// 追加输出。会话不存在时返回 null（迟到的 pty 输出不许把已回收的会话复活）。
    /// </summary>
    public PtyOutputChunk? AppendOutput(string id, ReadOnlySpan<byte> data)
    {
        lock (_gate)
        {
            if (!_sessions.TryGetValue(id, out var session)) return null;
            // T-573 刀 5：沉默窗口从这里算起（完成判据的唯一依据，不进文本）。
            session.LastOutputAt = _clock();
            return session.Output.Append(data);
        }
    }

    /// <summary>
    /// 把「沉默窗口」的起点刷成现在（T-573 刀 5）。
    /// </summary>
    /// <remarks>
    /// 刚提交命令、还没吐出任何字节时，<see cref="PtySession.LastOutputAt"/> 还停在上一条命令上。
    /// 不刷新的话，新命令一落地就满足「已经静默很久」，会被当成已跑完。
    /// </remarks>
    public void Touch(string id)
    {
        lock (_gate)
        {
            if (_sessions.TryGetValue(id, out var session)) session.LastOutputAt = _clock();
        }
    }

    /// <summary>
    /// 读「上次读过之后」的新输出，并把游标推到当前 seq。
    /// 会话不存在返回 null；没有新输出返回空列表（空是合法答案，不是错误）。
    /// </summary>
    public List<PtyOutputChunk>? ReadFresh(string id)
    {
        lock (_gate)
        {
            PruneExpiredExitedLocked();
            if (!_sessions.TryGetValue(id, out var session)) return null;

            var fresh = session.Output.ChunksAfter(session.LastReadSeq);

            // 游标推到「已分配的最高 seq」，不是「最后一片的 seq」—— 否则缓冲把中间若干片丢掉时，
            // 游标会停在被丢掉的区间里，下一次读会把已经读过的分片再给一遍。
            session.LastReadSeq = session.Output.NextSeq;
            return fresh;
        }
    }

    /// <summary>整段缓冲副本（`terminal:list` 的 `includeBuffer`）。</summary>
    public List<PtyOutputChunk>? Snapshot(string id)
    {
        lock (_gate) return _sessions.TryGetValue(id, out var session) ? session.Output.Snapshot() : null;
    }

    public bool MarkExited(string id, int exitCode)
    {
        lock (_gate)
        {
            if (!_sessions.TryGetValue(id, out var session)) return false;
            session.ExitCode = exitCode;
            session.ExitedAt = _clock();
            return true;
        }
    }

    public bool Remove(string id)
    {
        lock (_gate) return _sessions.Remove(id);
    }

    /// <summary>
    /// 回收退出超过 <see cref="ExitedSessionRetentionMs"/> 的会话；返回回收条数。
    /// </summary>
    public int PruneExpiredExited()
    {
        lock (_gate) return PruneExpiredExitedLocked();
    }

    private int PruneExpiredExitedLocked()
    {
        var now = _clock();
        List<string>? expired = null;
        foreach (var session in _sessions.Values)
        {
            if (session.ExitedAt is { } exitedAt && now - exitedAt > ExitedSessionRetentionMs)
            {
                (expired ??= new List<string>()).Add(session.Id);
            }
        }

        if (expired is null) return 0;
        foreach (var id in expired) _sessions.Remove(id);
        return expired.Count;
    }

    private int ActiveCountLocked()
    {
        var active = 0;
        foreach (var session in _sessions.Values)
        {
            if (session.IsRunning) active += 1;
        }

        return active;
    }

    /// <summary>
    /// T-574：标题去重的作用域 = **同一个 dock**，也就是同一个 `sessionId`。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 为什么按 `sessionId` 而不是全库：dock 只显示本会话的 tab（渲染层按 `sessionId` 过滤），
    /// 别的会话里那个同名 tab 用户根本看不见，给它让号反而会让序号莫名其妙地跳。
    /// </para>
    /// <para>
    /// 为什么连已退出的会话也算：退出后 120 秒内还能回读、tab 也还可能留在 dock 上，
    /// 这时候新开一个同名 tab 撞的正是它。回收之后自然重新从头取号（见 <see cref="TerminalTitle"/> 的最小空闲序号）。
    /// </para>
    /// <para>
    /// 没有 `sessionId` 的会话**不参与去重**：它不属于任何 dock（没有 pane 指着它时 dock 根本
    /// 显示不出来），也就没有「撞名」这回事。这一条同时保住了
    /// `AssertTitleFallsBackToShellFileName` 的既有口径 —— 那条断言验的是「回落成 shell 文件名」，
    /// 不是「第几个同名」。
    /// </para>
    /// </remarks>
    private string ResolveTitleLocked(PtySessionSpec spec)
    {
        var baseTitle = string.IsNullOrWhiteSpace(spec.Title)
            ? DeriveTitle(spec.Shell)
            : spec.Title.Trim();
        if (baseTitle.Length == 0) return baseTitle;

        var scope = spec.SessionId;
        if (string.IsNullOrWhiteSpace(scope)) return baseTitle;

        List<string>? taken = null;
        foreach (var existing in _sessions.Values)
        {
            if (!string.Equals(existing.SessionId, scope, StringComparison.Ordinal)) continue;
            (taken ??= new List<string>()).Add(existing.Title);
        }

        return taken is null ? baseTitle : TerminalTitle.ResolveUnique(baseTitle, taken);
    }

    private static string DeriveTitle(string? shell)
    {
        if (string.IsNullOrWhiteSpace(shell)) return string.Empty;
        var trimmed = shell.Trim();
        var cut = trimmed.LastIndexOfAny(new[] { '\\', '/' });
        return cut >= 0 && cut + 1 < trimmed.Length ? trimmed[(cut + 1)..] : trimmed;
    }
}
