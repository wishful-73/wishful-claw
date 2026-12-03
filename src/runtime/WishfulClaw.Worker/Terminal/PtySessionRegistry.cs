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
    /// 三态：<c>true</c> 提交过且没判到结束、<c>false</c> 已判到结束或被 Ctrl+C、
    /// <c>null</c> 从未提交过命令（或这条命令没法安全地包锚点）。
    /// 与 TS `TerminalSession.commandRunning` 同一语义 —— 它的取值决定 `terminal/start`
    /// 走「attach 正在跑的」还是「往空闲 shell 里重敲」。
    /// </remarks>
    public bool? CommandRunning { get; internal set; }

    /// <summary>
    /// 本次命令的结束锚点 token（<see cref="TerminalCommandLifecycle"/>）。
    /// 只认自己写下去的那个，防上一轮残留的输出把新命令判成「已结束」。
    /// </summary>
    public string? SentinelToken { get; internal set; }

    /// <summary>
    /// 上一次写进 shell 的**原样文本**（T-571）。
    /// 判定「这一行是回显还是真实输出」时拿它做等值比对，不再靠引号位置猜。
    /// </summary>
    public string? LastWrittenLine { get; internal set; }

    /// <summary>
    /// 我们写进这个 shell 的脚手架登记簿（T-571）。
    /// </summary>
    /// <remarks>
    /// 挂在会话上而不是全局：同一台机器可能同时开着多条终端，
    /// A 会话的锚点不该影响 B 会话的清洗判断。
    /// </remarks>
    internal TerminalScaffoldRegistry Scaffolds { get; } = new();

    /// <summary>
    /// 「我说了什么、什么时候说的」—— 输出区间的切分依据（T-573）。
    /// </summary>
    /// <remarks>
    /// 与 <see cref="Scaffolds"/> 挂在同一个会话上的理由相同：A 会话的锚点不该影响 B 会话。
    /// 两者寿命不同：<see cref="Scaffolds"/> 还没退役（<c>ObserveFinished</c> 仍需它），
    /// 而 <see cref="Scaffolds" /> 里的清洗职责已全部交给本属性。
    /// </remarks>
    internal TerminalTranscript Transcript { get; } = new();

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
                Title = string.IsNullOrWhiteSpace(spec.Title) ? DeriveTitle(spec.Shell) : spec.Title.Trim(),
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
            return session.Output.Append(data);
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

    private static string DeriveTitle(string? shell)
    {
        if (string.IsNullOrWhiteSpace(shell)) return string.Empty;
        var trimmed = shell.Trim();
        var cut = trimmed.LastIndexOfAny(new[] { '\\', '/' });
        return cut >= 0 && cut + 1 < trimmed.Length ? trimmed[(cut + 1)..] : trimmed;
    }
}
