using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-568 / T-569 · **纯函数层**：锚点的包装、识别、token 形态、壳名判定。
/// </summary>
/// <remarks>
/// <para>
/// 本文件与 <c>TerminalReuseChecks.cs</c> 是同一个类的两半（<c>partial</c>），
/// 按「能不能在没有 pty 的机器上跑」切开（2026-12-03，拆之前 626 行，撞了 500 行门禁）：
/// </para>
/// <list type="bullet">
/// <item><b>这里</b> —— 不 spawn 进程，纯字符串进出，任何机器都能跑，失败信息也最短；</item>
/// <item><b>那里</b> —— 要真 ConPTY，`PtyBackend.IsSupported` 为假时整段跳过。</item>
/// </list>
/// <para>
/// 拆的边界是「要不要真终端」，不是「功能相近」：混在一起时，一台没有 ConPTY 的机器
/// 会把纯函数那几十条也一起跳过，于是数字好看、覆盖是空的。
/// </para>
/// </remarks>
internal static partial class TerminalReuseChecks
{
    /// <summary>两种壳都要产出可被识别的锚点，且锚点里必须带这次给的 token。</summary>
    /// <remarks>
    /// 判据不能拿**包装后的命令行**去验（T-570 缺陷 3）：那正好是 PSReadLine 会回显的形状，
    /// 而回显**不算**命令结束。所以这里拿「执行输出里的真实形态」—— 裸锚点、独占一行 —— 去验。
    /// </remarks>
    private static void AssertWrapProducesADeterministicMarker()
    {
        var token = TerminalCommandLifecycle.NewToken();

        var ps = TerminalCommandLifecycle.Wrap("Get-Date", token, isPowerShell: true);
        Assert("PowerShell 的包装带着 token", ps.Contains(token, StringComparison.Ordinal));
        Assert("PowerShell 的包装能被自己识别出来",
            TerminalCommandLifecycle.ObserveFinished($"Get-Date\r\n__WC_DONE_{token}__\r\nPS> ", token));

        var cmd = TerminalCommandLifecycle.Wrap("dir", token, isPowerShell: false);
        Assert("cmd 的包装带着 token", cmd.Contains(token, StringComparison.Ordinal));
        Assert("cmd 的包装能被自己识别出来",
            TerminalCommandLifecycle.ObserveFinished($"dir\r\n__WC_DONE_{token}__\r\nC:\\> ", token));

        // PowerShell 下不能加括号：分组运算符会捕获 stdout 并按控制台编码转字符串（T-332）。
        Assert("PowerShell 的包装不加分组括号", !ps.TrimStart().StartsWith('('));
    }

    /// <summary>多行 / 空命令包不了 —— 返回原命令，调用方据此把 `CommandRunning` 留 null。</summary>
    private static void AssertWrapRefusesMultiLineCommands()
    {
        var token = TerminalCommandLifecycle.NewToken();

        Assert("空命令原样返回", TerminalCommandLifecycle.Wrap("  ", token, true) == "  ");
        var multi = TerminalCommandLifecycle.Wrap("echo a\necho b", token, true);
        Assert("多行命令原样返回", multi == "echo a\necho b");
        Assert("多行命令不会骗出一个锚点", !TerminalCommandLifecycle.ObserveFinished(multi, token));
    }

    /// <summary>
    /// **本单最容易写错的一条**：同一 tab 复用后，缓冲里还留着上一轮的输出。
    /// 若按前缀泛匹配，新命令刚提交就会被判成「已结束」，于是每次 start 都重敲。
    /// </summary>
    private static void AssertObserveOnlyMatchesItsOwnToken()
    {
        var oldToken = TerminalCommandLifecycle.NewToken();
        var newToken = TerminalCommandLifecycle.NewToken();
        var stale = $"上次的输出\n__WC_DONE_{oldToken}__\n提示符> ";

        Assert("别人 token 的锚点不算数", !TerminalCommandLifecycle.ObserveFinished(stale, newToken));
        Assert("自己的 token 才算数", TerminalCommandLifecycle.ObserveFinished(stale, oldToken));
        Assert("空 token 永不命中", !TerminalCommandLifecycle.ObserveFinished(stale, string.Empty));
        Assert("空输出永不命中", !TerminalCommandLifecycle.ObserveFinished(string.Empty, oldToken));

        // T-570 缺陷 3（真机拓出来的）：PSReadLine 的命令回显行里带着锚点字串，
        // 但**被引号包着**、不独占一行。旧实现只看 Contains，于是命令刚写下去就被判「已跑完」，
        // 同命令再来一发就走 idle 分支重敲，**同一条命令真的执行两遍**。
        // 形态取自 2026-12-03 真实 pty 缓冲（非推测）。
        var echo = $"\u001b[93mWrite-Output \u001b[36m\"{TerminalCommandLifecycle.SentinelPrefix}{oldToken}__\"\r\n";
        Assert("回显行里的锚点不算命令结束（T-570 缺陷 3）",
            !TerminalCommandLifecycle.ObserveFinished(echo, oldToken));

        // 但真实输出行（裸的、独占一行）必须算结束，否则会永远等下去。
        var real = $"\u001b[mECHO-1\r\n{TerminalCommandLifecycle.SentinelPrefix}{oldToken}__\r\nPS C:\\x> ";
        Assert("输出行里的裸锚点算结束", TerminalCommandLifecycle.ObserveFinished(real, oldToken));

        // 回显与输出同时在（复用 tab 的真实形状）：仍要判成结束。
        Assert("回显 + 输出同时出现时算结束",
            TerminalCommandLifecycle.ObserveFinished(echo + real, oldToken));

        // cmd 的回显长这样：`dir & echo __WC_DONE_x__`（前面是空格、后面是行尾）。
        // 只卡后侧会放过它，所以两侧都得卡。
        Assert("cmd 回显行不算结束",
            !TerminalCommandLifecycle.ObserveFinished($"C:\\>dir & echo {TerminalCommandLifecycle.SentinelPrefix}{oldToken}__\r\n", oldToken));

        // ── T-571：把「我们写下去的那一行」交给判据，回显靠等值比对排掉 ──
        // 这一条不需要知道引号在哪、ANSI 在哪、提示符长什么样。
        //
        // 【诚实标注】在**当前**锚点语法下（`cmd ; Write-Output "锚点"`），引号把锚点包住了，
        // 行边界判据本来也能让回显落榜。所以下面第一条**不是独立的防线**，它与旧判据重叠；
        // 我已实测反证过：把 `RemoveEchoLines` 短路掉，177 条断言依旧全绿。
        // 留着它的理由只有一个 —— 它守的是**行为**（这种形状必须不判结束），
        // 一旦哪天锚点改成裸输出（如 `echo __WC_DONE_x__`），它就会成为唯一的防线。
        var written = $"Write-Output HELLO ; Write-Output \"{TerminalCommandLifecycle.SentinelPrefix}{oldToken}__\"";
        var echoPlain = $"PS C:\\x> {written}\r\n";
        Assert("整行回显（带提示符、无色）不算结束（T-571）",
            !TerminalCommandLifecycle.ObserveFinished(echoPlain, oldToken, written));

        // 但真输出跟着来时，仍然要判成结束（否则会永远等下去）。
        var withReal = echoPlain + $"HELLO\r\n{TerminalCommandLifecycle.SentinelPrefix}{oldToken}__\r\nPS C:\\x> ";
        Assert("回显排掉后，真输出行依旧算结束（T-571）",
            TerminalCommandLifecycle.ObserveFinished(withReal, oldToken, written));
    }

    /// <summary>
    /// 退役说明：原 <c>AssertStripMarkerRemovesOnlyTheMarkerLine</c> 与本方法合并后删除（T-573 刀 3）。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 它验的是 <c>TerminalScaffoldRegistry.Strip</c> —— 那个类靠「这行像不像回声」判断，
    /// 已经整个删掉了。它的每条覆盖都逐条搬到了 <c>TranscriptChecks</c>：
    /// </para>
    /// <list type="bullet">
    /// <item>锚点行被清 → <c>AssertEchoAndMarkerAreRemoved</c>；</item>
    /// <item>双锚点 → <c>AssertDoubleMarkerInOneBuffer</c>；</item>
    /// <item>历史 token → <c>AssertStaleTokenStillCut</c>；</item>
    /// <item>用户同形串不被动 → <c>AssertUnregisteredLookalikeIsKept</c>；</item>
    /// <item>行尾空白不被削（T-340） → <c>AssertDiffTrailingSpaceSurvives</c>；</item>
    /// <item>真机回显残骸 → <c>AssertRealReceiptIsCleaned</c>；</item>
    /// <item>命令原文当数据打出不被删 → <c>AssertDataLineEqualToCommandIsKept</c>。
    /// </list>
    /// <para>
    /// 留这段注释而不是直接抹掉：半年后有人问「回显行那段断言去哪了」，
    /// 应该在原处看到去向，而不是凭空消失（开发工作流 §五 状态行纪律）。
    /// </para>
    /// </remarks>
    private static void LegacyStripMarkerChecksRetired()
    {
        // 空方法体：唯一的目的是把上面那段去向说明留在原位置。
    }

    private static void AssertIsPowerShellReadsTheFileName()
    {
        Assert("pwsh.exe 带路径也认", TerminalCommandLifecycle.IsPowerShell(@"C:\Users\a\.wishful-work\runtime\pwsh\7.7.0\pwsh.exe"));
        Assert("powershell.exe 认", TerminalCommandLifecycle.IsPowerShell(@"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"));
        Assert("裸名 pwsh 认", TerminalCommandLifecycle.IsPowerShell("pwsh"));
        Assert("cmd.exe 不认", !TerminalCommandLifecycle.IsPowerShell(@"C:\Windows\system32\cmd.exe"));
        Assert("空壳名不认", !TerminalCommandLifecycle.IsPowerShell(string.Empty));
    }

    private static void AssertTokenIsSixteenLowercaseHex()
    {
        var token = TerminalCommandLifecycle.NewToken();
        Assert("token 长 16", token.Length == 16);
        Assert("token 是合法形态", TerminalCommandLifecycle.IsWellFormedToken(token));

        var tokens = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < 64; i++) tokens.Add(TerminalCommandLifecycle.NewToken());
        Assert("token 不重复（随机源可用）", tokens.Count == 64);
        Assert("大写十六进制不认", !TerminalCommandLifecycle.IsWellFormedToken("ABCDEF0123456789"));
    }
}
