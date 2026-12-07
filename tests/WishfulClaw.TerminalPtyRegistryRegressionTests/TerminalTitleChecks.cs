using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-574 回归（C# 侧）：同一会话（同一个 <c>sessionId</c>）里标题撞名，后来的加 ` (2)`、` (3)`。
///
/// 这条改动两边都有（`terminal-handlers.ts` / `PtySessionRegistry.cs`），所以判据也必须两边都有 ——
/// 双轨期最贵的错就是「同一件事两个后端给出不同答案」，而这里连名字都要让用户看见。
///
/// 钉的是 <see cref="PtySessionRegistry"/> 里的真正赋名处，不是那个纯函数：
/// 纯函数（<c>TerminalTitle</c>）由 TS 侧 <c>tests/terminal-title</c> 同口径钉住，
/// 而「作用域取哪个字段」「空 sessionId 参不参与去重」这些只有注册表知道。
/// </summary>
internal static class TerminalTitleChecks
{
    public static void Run()
    {
        AssertNoCollisionLeavesTitleAlone();
        AssertCollisionAppendsOrdinalWithinTheSameSession();
        AssertOrdinalsRefillAfterASessionIsDropped();
        AssertOtherSessionsDoNotConsumeOrdinals();
        AssertMissingSessionIdSkipsDeduplication();
        AssertExitedSessionsStillHoldTheirTitle();
    }

    private static void AssertNoCollisionLeavesTitleAlone()
    {
        var registry = NewRegistry();
        var first = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        Assert("第一条同名标题原样不动", first.Title == "build");

        var other = registry.TryCreate(Spec("deploy", "dock-1"), out _)!;
        Assert("不同标题不互相影响", other.Title == "deploy");
    }

    private static void AssertCollisionAppendsOrdinalWithinTheSameSession()
    {
        var registry = NewRegistry();
        var first = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        var second = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        var third = registry.TryCreate(Spec("build", "dock-1"), out _)!;

        Assert("第一次用原名", first.Title == "build");
        Assert("第二次同名加 (2)，且 id 不动", second.Title == "build (2)");
        Assert("第三次同名接 (3)", third.Title == "build (3)");
        Assert("三个 tab 的 id 互不相同",
            first.Id != second.Id && second.Id != third.Id && first.Id != third.Id);
    }

    private static void AssertOrdinalsRefillAfterASessionIsDropped()
    {
        // 取「最小空闲序号」而不是「个数 +1」：关掉中间那个之后，下一个补回它的号，
        // dock 上才不会出现 1、3、4 这种越关越大的缺口。
        var registry = NewRegistry();
        registry.TryCreate(Spec("build", "dock-1"), out _);
        var second = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        registry.TryCreate(Spec("build", "dock-1"), out _);

        Assert("先把 (2) 建出来", second.Title == "build (2)");
        Assert("移除成功", registry.Remove(second.Id));

        var refilled = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        Assert("空出来的 (2) 被补上，不是跳到 (4)", refilled.Title == "build (2)");
    }

    private static void AssertOtherSessionsDoNotConsumeOrdinals()
    {
        // 作用域按 sessionId：别的 dock 里那个「build」用户看不见，不该让号。
        var registry = NewRegistry();
        var a = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        var b = registry.TryCreate(Spec("build", "dock-2"), out _)!;

        Assert("另一个会话里的同名 tab 不抢号", a.Title == "build" && b.Title == "build");
    }

    private static void AssertMissingSessionIdSkipsDeduplication()
    {
        // 没有 sessionId 就不属于任何 dock，也就没有撞名这回事 ——
        // 这条同时保住了 AssertTitleFallsBackToShellFileName 的既有口径。
        var registry = NewRegistry();
        var first = registry.TryCreate(Spec("build", null), out _)!;
        var second = registry.TryCreate(Spec("build", null), out _)!;

        Assert("无会话归属的同名标题不被改号", first.Title == "build" && second.Title == "build");
    }

    private static void AssertExitedSessionsStillHoldTheirTitle()
    {
        // 退出后 120 秒内 tab 还可能留在 dock 上，此时新开同名 tab 撞的正是它。
        var registry = NewRegistry();
        var first = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        Assert("先把原会话标记退出", registry.MarkExited(first.Id, 0));

        var second = registry.TryCreate(Spec("build", "dock-1"), out _)!;
        Assert("已退出但未回收的 tab 仍然占着名字", second.Title == "build (2)");
    }

    private static PtySessionRegistry NewRegistry()
    {
        var next = 0;
        return new PtySessionRegistry(clock: () => 1_000_000L, idFactory: () => $"term-title-{next++}");
    }

    private static PtySessionSpec Spec(string title, string? sessionId)
        => new(Shell: @"C:\Program Files\PowerShell\7\pwsh.exe", Cwd: @"D:\claw\wishful-claw", Title: title, SessionId: sessionId);

    /// <summary>
    /// 转发到 <see cref="Program.Assert"/> —— 计数只有一份（T-569 教训：自带同名私有 Assert
    /// 会让断言真跑却一条都不计入总数）。
    /// </summary>
    private static void Assert(string name, bool ok) => Program.Assert(name, ok);
}
