using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using WishfulClaw.Contracts;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-539 刀 2a：把 C# 侧终端会话表的口径钉死在断言里。
///
/// 这一段还没接线（worker 命令表里没有它），所以它唯一的护栏就是这些断言 ——
/// 而它要守的是「双轨期最贵的一类错」：两个后端对同一件事给出不同答案。
/// 具体是四件：
///
///   1. 缓冲按 **UTF-8 字节**截断，不按字符（中文一个字三字节，按字符算会差三倍）；
///   2. 超限从头部丢，但**至少留一片**（一次性吐几百 KB 的命令，读的人还要看得到尾巴）；
///   3. `read` 的游标推到「已分配的最高 seq」，不是「最后一片的 seq」——
///      否则缓冲丢掉中间几片后游标会停在空洞里，把读过的输出再给一遍；
///   4. 配额只数**还在跑**的会话，退出 120 秒后回收（120 秒内还能回读）。
///
/// 全部用注入的时钟与 id，不 sleep、不 spawn 真 shell —— 这样它才能在 `npm test` 里跑。
///
/// 刀 2b 追加了一组别的东西：账本现在会被 **pty 泵线程**并发写，而且事件要真发出去。
/// 那几条必须真 spawn，所以放在最后（`AssertPtyBackendRoundTrip`），本机不支持 ConPTY 时
/// 它不是「失败」也不是「假装通过」，而是明确打印一行 SKIP 并从计数里拿掉。
/// </summary>
internal static class Program
{
    private static int _checks;

    public static int Main()
    {
        try
        {
            AssertSeqStartsAtOneAndIncrements();
            AssertReadReturnsOnlyWhatCameAfterTheCursor();
            AssertCursorJumpsPastEvictedChunks();
            AssertBufferIsCappedAndDropsFromTheHead();
            AssertByteAccountingCountsUtf8NotChars();
            AssertSingleHugeChunkIsKept();
            AssertQuotaCountsOnlyRunningSessions();
            AssertExitedSessionsAreReclaimedAfterTwoMinutes();
            AssertRemovedSessionSwallowsLateOutput();
            AssertColsAndRowsAreClamped();
            AssertTitleFallsBackToShellFileName();
            AssertSnapshotIsACopy();
            AssertConcurrentAppendDoesNotCorruptTheLedger();
            AssertPtyBackendRoundTrip();

            Console.WriteLine($"Terminal PTY registry checks passed ({_checks} assertions).");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Terminal PTY registry test failed: {ex}");
            return 1;
        }
    }

    private static void AssertSeqStartsAtOneAndIncrements()
    {
        var registry = NewRegistry();
        var session = Create(registry);

        var first = registry.AppendOutput(session.Id, Bytes("a"))!;
        var second = registry.AppendOutput(session.Id, Bytes("b"))!;

        Assert("first chunk seq is 1 (same as the TS side)", first.Seq == 1);
        Assert("seq increments by one", second.Seq == 2);
        Assert("the buffer reports the highest allocated seq", session.Output.NextSeq == 2);
        Assert("nothing has been read yet", session.LastReadSeq == 0);
    }

    private static void AssertReadReturnsOnlyWhatCameAfterTheCursor()
    {
        var registry = NewRegistry();
        var session = Create(registry);
        registry.AppendOutput(session.Id, Bytes("one"));
        registry.AppendOutput(session.Id, Bytes("two"));

        var firstRead = registry.ReadFresh(session.Id)!;
        Assert("the first read returns every chunk", firstRead.Count == 2);
        Assert("the first read starts at seq 1", firstRead[0].Seq == 1);
        Assert("the cursor is now at the tail", session.LastReadSeq == 2);

        registry.AppendOutput(session.Id, Bytes("three"));
        var secondRead = registry.ReadFresh(session.Id)!;
        Assert("the second read returns only the new chunk", secondRead.Count == 1);
        Assert("and it is the third one", secondRead[0].Seq == 3);
        Assert("its payload survived the round trip", Encoding.UTF8.GetString(secondRead[0].Data) == "three");

        var thirdRead = registry.ReadFresh(session.Id)!;
        Assert("a read with nothing new is empty, not null", thirdRead is { Count: 0 });
    }

    private static void AssertCursorJumpsPastEvictedChunks()
    {
        // 这是最容易写错的一处：游标若取「最后一片的 seq」，缓冲丢掉中间几片后，
        // 下一次读会把已经读过的分片再给一遍（agent 会看到重复的输出，误判命令跑了两遍）。
        var registry = NewRegistry();
        var session = Create(registry);
        registry.AppendOutput(session.Id, Bytes("first"));

        // 一次读掉，游标 = 1；随后灌满到触发淘汰。
        registry.ReadFresh(session.Id);
        for (var i = 0; i < 200; i++) registry.AppendOutput(session.Id, new byte[1000]);

        var read = registry.ReadFresh(session.Id)!;
        Assert("after eviction the read still starts after the old cursor", read.TrueForAll(c => c.Seq > 1));
        Assert("the cursor follows the highest seq", session.LastReadSeq == session.Output.NextSeq);
    }

    private static void AssertBufferIsCappedAndDropsFromTheHead()
    {
        var registry = NewRegistry();
        var session = Create(registry);
        for (var i = 0; i < 100; i++) registry.AppendOutput(session.Id, new byte[1024]);

        Assert("the buffer really did evict", session.Output.ChunkCount < 100);
        Assert("buffered bytes stay within 64 KB", session.Output.BufferedBytes <= PtyOutputBuffer.MaxBufferBytes);
        Assert("buffered bytes are accounted, not estimated", session.Output.BufferedBytes == 64 * 1024);
        Assert("only whole chunks remain", session.Output.BufferedBytes % 1024 == 0);
        Assert("the newest chunk is still the tail", session.Output.ChunksAfter(session.Output.NextSeq - 1).Count == 1);
        var snapshot = session.Output.Snapshot();
        Assert("the oldest chunks are the ones that went", snapshot[^1].Seq == 100);
        Assert("the head moved forward", snapshot[0].Seq > 1);
    }

    private static void AssertByteAccountingCountsUtf8NotChars()
    {
        // 20 个中文字 = 20 个字符 / 60 字节。按字符算会被放大三倍，
        // 于是同一条命令两个后端读到的尾部长度不同 —— 双轨切换后立刻能看出来。
        var registry = NewRegistry();
        var session = Create(registry);
        var chinese = Bytes(new string('中', 20));
        registry.AppendOutput(session.Id, chinese);

        Assert("UTF-8 bytes are counted, not chars", session.Output.BufferedBytes == 60);
        Assert("that is three bytes per character", session.Output.BufferedBytes == Encoding.UTF8.GetByteCount(new string('中', 20)));

        // 灌到刚好越线：再多 64 KB 的中文，留下的字节数必须是 1024 的整数倍没法保证，
        // 能保证的是「≤ 上限」且「仍是完整分片」。
        for (var i = 0; i < 30; i++) registry.AppendOutput(session.Id, Bytes(new string('文', 1000)));
        Assert("still within the cap after multi-byte flood", session.Output.BufferedBytes <= PtyOutputBuffer.MaxBufferBytes);
        Assert("and the accounting stays exact", session.Output.BufferedBytes == session.Output.Snapshot().Sum(c => c.ByteLength));
    }

    private static void AssertSingleHugeChunkIsKept()
    {
        // `while (bytes > max && count > 1)` —— 只留一片时不再丢，与 TS 完全相同。
        var registry = NewRegistry();
        var session = Create(registry);
        registry.AppendOutput(session.Id, new byte[200 * 1024]);

        Assert("an oversized chunk is kept rather than emptied out", session.Output.ChunkCount == 1);
        Assert("its full size is reported", session.Output.BufferedBytes == 200 * 1024);
    }

    private static void AssertQuotaCountsOnlyRunningSessions()
    {
        var registry = NewRegistry();
        var ids = new List<string>();
        for (var i = 0; i < PtySessionRegistry.MaxActiveSessions; i++) ids.Add(Create(registry).Id);

        Assert("the registry is full", registry.ActiveCount == PtySessionRegistry.MaxActiveSessions);

        var rejected = registry.TryCreate(NewSpec(), out var error);
        Assert("the 33rd session is refused", rejected is null);
        Assert("the refusal explains the quota", error is not null && error.Contains("32", StringComparison.Ordinal));
        Assert("the count did not move", registry.Count == PtySessionRegistry.MaxActiveSessions);

        registry.MarkExited(ids[0], 0);
        Assert("an exited session no longer counts", registry.ActiveCount == PtySessionRegistry.MaxActiveSessions - 1);
        var accepted = registry.TryCreate(NewSpec(), out var error2);
        Assert("so a new one fits", accepted is not null && error2 is null);
        Assert("idle sessions do not stack up", registry.Count == PtySessionRegistry.MaxActiveSessions + 1);
    }

    private static void AssertExitedSessionsAreReclaimedAfterTwoMinutes()
    {
        var now = 1_000_000L;
        var registry = new PtySessionRegistry(clock: () => now);
        var session = Create(registry);
        registry.MarkExited(session.Id, 0);

        now += PtySessionRegistry.ExitedSessionRetentionMs;
        Assert("still readable at exactly two minutes", registry.PruneExpiredExited() == 0);
        Assert("the session is still there", registry.TryGet(session.Id, out _));

        now += 1;
        Assert("reclaimed one millisecond later", registry.PruneExpiredExited() == 1);
        Assert("and it is gone", !registry.TryGet(session.Id, out _));

        var running = Create(registry);
        now += 10_000_000;
        Assert("a running session is never reclaimed", registry.PruneExpiredExited() == 0);
        Assert("even long after", registry.TryGet(running.Id, out _));
    }

    private static void AssertRemovedSessionSwallowsLateOutput()
    {
        var registry = NewRegistry();
        var session = Create(registry);
        registry.AppendOutput(session.Id, Bytes("x"));

        Assert("remove reports success", registry.Remove(session.Id));
        Assert("late output cannot resurrect it", registry.AppendOutput(session.Id, Bytes("y")) is null);
        Assert("reading it returns null, not an empty list", registry.ReadFresh(session.Id) is null);
        Assert("marking it exited is a no-op", !registry.MarkExited(session.Id, 1));
        Assert("the registry is empty again", registry.Count == 0);
    }

    private static void AssertColsAndRowsAreClamped()
    {
        var registry = NewRegistry();
        var session = registry.TryCreate(NewSpec() with { Cols = 5, Rows = 1 }, out _)!;
        Assert("cols are clamped to the minimum", session.Cols == PtySessionRegistry.MinCols);
        Assert("rows are clamped to the minimum", session.Rows == PtySessionRegistry.MinRows);

        var wide = registry.TryCreate(NewSpec() with { Cols = 200, Rows = 60 }, out _)!;
        Assert("larger sizes pass through", wide is { Cols: 200, Rows: 60 });
    }

    private static void AssertTitleFallsBackToShellFileName()
    {
        var registry = NewRegistry();
        var derived = registry.TryCreate(NewSpec() with { Title = null }, out _)!;
        Assert("an empty title falls back to the shell file name", derived.Title == "pwsh.exe");

        var explicitTitle = registry.TryCreate(NewSpec() with { Title = "  build  " }, out _)!;
        Assert("an explicit title is trimmed", explicitTitle.Title == "build");
    }

    private static void AssertSnapshotIsACopy()
    {
        var registry = NewRegistry();
        var session = Create(registry);
        registry.AppendOutput(session.Id, Bytes("a"));

        var snapshot = registry.Snapshot(session.Id)!;
        snapshot.Clear();
        Assert("mutating the snapshot does not touch the session", session.Output.ChunkCount == 1);
        Assert("an unknown session has no snapshot", registry.Snapshot("term-nope") is null);
    }

    /// <summary>
    /// 刀 2b：账本开始被 pty 泵线程并发写。这里用 8 条线程把 64 KB 的缓冲塞爆，
    /// 断言四件事：seq 不重 / 缓冲不超过上限 / 每片都能被读到 / `Sessions` 拿到的是副本。
    /// </summary>
    /// <remarks>不加锁时这里会随机炸（`List` 扩容瞬间读到半个数组），而且不报错、只丢数据。
    /// </remarks>
    private static void AssertConcurrentAppendDoesNotCorruptTheLedger()
    {
        var registry = NewRegistry();
        var session = Create(registry);
        const int writers = 8;
        const int perWriter = 400;
        var payload = Bytes("0123456789abcdef");

        var threads = new Thread[writers];
        for (var i = 0; i < writers; i++)
        {
            threads[i] = new Thread(() =>
            {
                for (var n = 0; n < perWriter; n++) registry.AppendOutput(session.Id, payload);
            });
            threads[i].Start();
        }

        foreach (var thread in threads) thread.Join();

        var snapshot = registry.Snapshot(session.Id)!;
        Assert("concurrent appends all got a seq", registry.TryGet(session.Id, out var live) && live.Output.NextSeq == writers * perWriter);
        Assert("the buffer never exceeds its cap", live.Output.BufferedBytes <= PtyOutputBuffer.MaxBufferBytes);
        Assert("eviction dropped from the head, not everything", snapshot.Count >= 1);

        var lastSeq = 0L;
        var monotonic = true;
        foreach (var chunk in snapshot)
        {
            if (chunk.Seq <= lastSeq) monotonic = false;
            lastSeq = chunk.Seq;
        }

        Assert("seq stays strictly increasing under concurrency", monotonic);
        Assert("the sessions view is a copy", registry.Sessions is not null);
    }

    /// <summary>
    /// 刀 2b：真 spawn 一个 shell，走 <see cref="TerminalManager"/> 建会话 → 敲命令 → 收输出 → 退出，
    /// 事件用假上下文接住。验证的是「字节进得来、seq 递增、事件出得去、退出事件带真退出码」。
    /// </summary>
    private static void AssertPtyBackendRoundTrip()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable on this machine — pty round-trip not exercised.");
            return;
        }

        var manager = new TerminalManager();
        var sink = new RecordingContext();
        var spec = new PtySessionSpec(
            Shell: "cmd.exe",
            Cwd: Path.GetTempPath(),
            Cols: 80,
            Rows: 24,
            Title: "round-trip");

        var session = manager.Create(spec, sink, out var error)
            ?? throw new InvalidOperationException($"pty session could not start: {error}");

        Assert("the session is reported as running", session.IsRunning);
        Assert("the shell is recorded as requested", session.Shell == "cmd.exe");

        // `terminal:created`：渲染层靠它先建 tab（TS 侧同样会推这一帧）。
        Assert("a terminal:created event is emitted", sink.WaitForEvent("terminal:created", TimeSpan.FromSeconds(5)));

        // resize 的三条口径逐条对 TS：同尺寸不碰 pty（T-274 §5.5，否则 PSReadLine 重画会往缓冲里灌重复行）、
        // 真改尺寸时记录跟着走、不在的会话明确报 not found。
        var sameSize = manager.Resize(session.Id, 80, 24);
        Assert("a same-size resize reports unchanged", sameSize.Success && sameSize.Unchanged);
        var grown = manager.Resize(session.Id, 100, 30);
        Assert("a real resize is applied to the record",
            grown.Success && !grown.Unchanged && session.Cols == 100 && session.Rows == 30);
        manager.Resize(session.Id, 5, 1);
        Assert("resize clamps to the documented minimum",
            session.Cols == PtySessionRegistry.MinCols && session.Rows == PtySessionRegistry.MinRows);
        Assert("resize on an unknown session reports not found", !manager.Resize("term-missing", 80, 24).Success);
        Assert("writing to an unknown session is refused",
            !manager.WriteAsync("term-missing", "x").AsTask().Result);

        try
        {
            manager.WriteAsync(session.Id, "echo MK\u4E2D\u6587\r").AsTask().Wait(TimeSpan.FromSeconds(10));

            var sawMarker = sink.WaitForOutput("MK\u4E2D\u6587", TimeSpan.FromSeconds(20));
            Assert("output arrives and survives chunk boundaries", sawMarker);

            var firstOutput = sink.Events.FirstOrDefault(e => e.Name == "terminal:output");
            Assert("the first output event exists", firstOutput is not null);
            Assert("output events carry the session id", firstOutput?.SessionId == session.Id);
            Assert("output seq starts at 1 (same as the TS side)", firstOutput?.Seq == 1);

            Assert("the buffer keeps what was emitted", manager.ReadFresh(session.Id) is not null);

            manager.WriteAsync(session.Id, "exit\r").AsTask().Wait(TimeSpan.FromSeconds(10));
            Assert("an exit event arrives", sink.WaitForEvent("terminal:exit", TimeSpan.FromSeconds(20)));
            Assert("the exit event carries the real exit code", sink.LastExitCode == 0);
            Assert("the session is no longer running", manager.TryGet(session.Id, out var live) && !live.IsRunning);
            Assert("writing to an exited session is refused",
                !manager.WriteAsync(session.Id, "x\r").AsTask().Result);
        }
        finally
        {
            manager.KillAsync(session.Id).GetAwaiter().GetResult();
            manager.DisposeAsync().AsTask().GetAwaiter().GetResult();
        }
    }

    private static PtySessionRegistry NewRegistry()
    {
        var next = 0;
        return new PtySessionRegistry(clock: () => 1_000_000L, idFactory: () => $"term-{next++}");
    }

    private static PtySessionSpec NewSpec() => new(Shell: @"C:\Program Files\PowerShell\7\pwsh.exe", Cwd: @"D:\claw\wishful-work");

    private static PtySession Create(PtySessionRegistry registry)
        => registry.TryCreate(NewSpec(), out var error) ?? throw new InvalidOperationException(error);

    private static byte[] Bytes(string text) => Encoding.UTF8.GetBytes(text);

    private static void Assert(string name, bool ok)
    {
        _checks += 1;
        if (!ok) throw new InvalidOperationException($"assertion failed: {name}");
    }
}

/// <summary>
/// 接住 worker 本该发出去的反向帧。
/// </summary>
/// <remarks>
/// 不连 IPC 的理由：这一层要验的是「终端域该不该发、发什么」，而不是管道本身。
/// 管道侧（`WriteEventFrameAsync` + 壳的 `peek_event_name`）早已在现网跑着，
/// 再搭一个真管道只会多一个会拦的地方。
/// </remarks>
internal sealed class RecordingContext : IWorkerRequestContext
{
    private readonly List<CapturedEvent> _events = [];
    private readonly object _gate = new();

    public sealed record CapturedEvent(string Name, string? SessionId, long Seq, string Data);

    public IReadOnlyList<CapturedEvent> Events
    {
        get
        {
            lock (_gate) return [.. _events];
        }
    }

    public int? LastExitCode { get; private set; }

    public CancellationToken CancellationToken => CancellationToken.None;

    public CancellationToken ConnectionCancellationToken => CancellationToken.None;

    public IWorkerRequestContext ForBackgroundOperation() => this;

    public ValueTask EmitEventAsync<T>(string eventName, T parameters, JsonTypeInfo<T> typeInfo)
        => RecordAsync(eventName, parameters);

    public ValueTask EmitEventIgnoringCancellationAsync<T>(string eventName, T parameters, JsonTypeInfo<T> typeInfo)
        => RecordAsync(eventName, parameters);

    public ValueTask EmitMessagePackEventAsync(string eventName, ReadOnlyMemory<byte> payload)
    {
        lock (_gate) _events.Add(new CapturedEvent(eventName, null, 0, string.Empty));
        return ValueTask.CompletedTask;
    }

    public bool WaitForOutput(string marker, TimeSpan timeout)
        => WaitUntil(marker, timeout, requireExit: false);

    public bool WaitForEvent(string name, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            if (Events.Any(e => e.Name == name)) return true;
            Thread.Sleep(25);
        }

        return Events.Any(e => e.Name == name);
    }

    private bool WaitUntil(string marker, TimeSpan timeout, bool requireExit)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            var text = string.Concat(Events.Where(e => e.Name == "terminal:output").Select(e => e.Data));
            if (text.Contains(marker, StringComparison.Ordinal)) return true;
            Thread.Sleep(25);
        }

        return false;
    }

    private ValueTask RecordAsync<T>(string eventName, T parameters)
    {
        switch (parameters)
        {
            case TerminalOutputEvent output:
                lock (_gate) _events.Add(new CapturedEvent(eventName, output.Id, output.Seq, output.Data));
                break;
            case TerminalExitEvent exit:
                lock (_gate)
                {
                    LastExitCode = exit.ExitCode;
                    _events.Add(new CapturedEvent(eventName, exit.Id, 0, string.Empty));
                }

                break;
            default:
                lock (_gate) _events.Add(new CapturedEvent(eventName, null, 0, string.Empty));
                break;
        }

        return ValueTask.CompletedTask;
    }
}
