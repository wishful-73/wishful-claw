using System.Text;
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
