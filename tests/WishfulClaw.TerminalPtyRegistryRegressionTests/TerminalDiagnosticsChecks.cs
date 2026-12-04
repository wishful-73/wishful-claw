using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-575 回归：`terminalId` 失效时那条诊断必须**能回答「是不是重启」**。
///
/// 2026-12-03 17:41 的现场已经过了，靠日志只剩一句「not found」定不了案。
/// 这条断言钉的不是「打了日志」，而是日志里那三样东西都在：
/// 失效的 id（能确认找的是哪个）、本进程启动指纹（能判断是不是重启）、
/// 当前账本内容（能判断是不是账本空了 / 有没有相近的 id）。
///
/// 少任何一样，下次现场照样只能猜 —— 那这条改动就白做了。
/// </summary>
internal static class TerminalDiagnosticsChecks
{
    public static void Run()
    {
        AssertEmptyLedgerStillExplainsItself();
        AssertFingerprintIsCarried();
        AssertLedgerListingIsStable();
    }

    private static void AssertEmptyLedgerStillExplainsItself()
    {
        var line = TerminalDiagnostics.DescribeMissingSession(
            "terminal/read",
            "term-0c53d431",
            [],
            "2026-12-03 17:41:02.118 (pid 4321)");

        Assert("诊断带上失效的 id", line.Contains("term-0c53d431", StringComparison.Ordinal));
        Assert("诊断带上出错的那条命令", line.Contains("terminal/read", StringComparison.Ordinal));
        // 账本为空 ≠ 什么都不用说：这正是「重启把账本清了」的形态，必须明写。
        Assert("空账本明写成 (空)，不留白", line.Contains("(空)", StringComparison.Ordinal));
        Assert("空账本报 0 条", line.Contains("账本 0 条", StringComparison.Ordinal));
    }

    private static void AssertFingerprintIsCarried()
    {
        var fingerprint = "2026-12-03 17:41:02.118 (pid 4321)";
        var line = TerminalDiagnostics.DescribeMissingSession("terminal/start", "term-x", ["term-a"], fingerprint);

        Assert("诊断带上本进程启动时刻", line.Contains("2026-12-03 17:41:02.118", StringComparison.Ordinal));
        // PID 是「重启前后」最好认的那个数字：同一时刻起了两次也能分开。
        Assert("诊断带上 PID", line.Contains("pid 4321", StringComparison.Ordinal));
    }

    private static void AssertLedgerListingIsStable()
    {
        var line = TerminalDiagnostics.DescribeMissingSession(
            "terminal/read",
            "term-gone",
            ["term-b(exited)", "term-a"],
            "2026-12-03 17:41:02.118 (pid 1)");

        // 排序只为了两次相同现场的日志能直接 diff；顺序不稳就得靠人眼对。
        Assert("账本按序数排序，两次现场可直接 diff",
            line.Contains("账本 2 条: term-a, term-b(exited)", StringComparison.Ordinal));
        Assert("已退出的会话带标记，不与会跑动的混为一谈",
            line.Contains("(exited)", StringComparison.Ordinal));
    }

    /// <summary>转发到 <see cref="Program.Assert"/>，计数只有一份（T-569 教训）。</summary>
    private static void Assert(string name, bool ok) => Program.Assert(name, ok);
}
