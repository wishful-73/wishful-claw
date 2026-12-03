using System.Text;
using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Worker.Modules;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-568：`terminal/start` 的复用判据。老大 2026-12-03 11:42 报的回归 ——
/// 同一条命令连发两次会得到两个 id、两次都 `reused:false`。
/// </summary>
/// <remarks>
/// <para>
/// 根因不是「判据算错」，而是**判据整个不存在**：C# 的 <c>TerminalStart</c> 直接新开，
/// `Reused: false` 是硬编码常量。所以这一组断言要钉三件不同的事：
/// </para>
/// <list type="number">
/// <item>纯函数层：锚点的包装与识别（不 spawn，任何机器都能跑）；</item>
/// <item>判据层：三条分支各一条，用真实的 pty 会话但只调一次 <c>TerminalStart</c>；</item>
/// <item>账本层：`CommandRunning` 的三态怎么变。</item>
/// </list>
/// <para>
/// 判据必须落在**出问题的那个入口**（记忆 #61）：报告来自 agent 的 `terminal:start`，
/// 所以第 2 组直接调 `TerminalModule.TerminalStart`，不拿渲染层的 `terminal:create` 验收。
/// </para>
/// </remarks>
internal static class TerminalReuseChecks
{
    /// <summary>
    /// 给 `TerminalModule.InvokeStart` 用的桩上下文：只要求两个属性与三个发事件方法。
    /// 事件一律吞掉（这里不断言事件，断言的是复用与账本），`CancellationToken` 用 `None` ——
    /// 一旦传一个会被取消的令牌，失败信息会变成「取消」而不是真因（记忆 #61 的同一类坑）。
    /// </summary>
    private sealed class StubContext : IWorkerRequestContext
    {
        public static readonly StubContext Instance = new();

        public CancellationToken CancellationToken => CancellationToken.None;

        public CancellationToken ConnectionCancellationToken => CancellationToken.None;

        public IWorkerRequestContext ForBackgroundOperation() => this;

        public ValueTask EmitEventAsync<T>(string eventName, T parameters, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> typeInfo)
            => ValueTask.CompletedTask;

        public ValueTask EmitEventIgnoringCancellationAsync<T>(string eventName, T parameters, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> typeInfo)
            => ValueTask.CompletedTask;

        public ValueTask EmitMessagePackEventAsync(string eventName, ReadOnlyMemory<byte> payload)
            => ValueTask.CompletedTask;
    }

    internal static void Run()
    {
        AssertWrapProducesADeterministicMarker();
        AssertWrapRefusesMultiLineCommands();
        AssertObserveOnlyMatchesItsOwnToken();
        AssertIsPowerShellReadsTheFileName();
        AssertTokenIsSixteenLowercaseHex();
        AssertOwnerIsRecordedPerEntryPoint();
        AssertReuseKeepsOneSession();
        AssertSlowCommandDoesNotRunTwice();
        AssertListAcceptsBothReplyShapes();
        AssertListFiltersBySession();
        AssertIdleBranchReportsTruthfully();
        AssertReadStripsMarkerToo();
    }

    /// <summary>
    /// T-570 第五节：`read` 的文本里不能露出锚点（`__WC_DONE_…`）。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 锚点是我们塞进 shell 的脚手架，不是命令输出。`start` 的 tail 早就剥了，`read` 之前
    /// 一直原样露出 —— 模型在 read 里看到它，会当成「命令还没结束」的残渣。
    /// </para>
    /// <para>
    /// **判据落在 `TerminalRead` 这个入口上**，而不是只验 `StripMarker` 纯函数（记忆 #61）：
    /// 纯函数早就验过了，漏的是「这个入口没调它」。坏的是接线，不是函数。
    /// </para>
    /// </remarks>
    private static void AssertReadStripsMarkerToo()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — read marker stripping not exercised.");
            return;
        }

        var manager = TerminalModule.Manager;
        var sessionId = $"marker-{Guid.NewGuid():N}";
        var cwd = Path.GetTempPath().Replace("\\", "\\\\");
        var args = JsonDocument.Parse($$"""
            {"command":"Write-Output MARKER-T570","sessionId":"{{sessionId}}","title":"T570 marker","cwd":"{{cwd}}"}
            """).RootElement;

        var started = ResultOf(TerminalModule.InvokeStart(args, StubContext.Instance).GetAwaiter().GetResult());
        var id = started.GetProperty("terminalId").GetString();
        if (string.IsNullOrEmpty(id))
        {
            Assert("marker 用例起了终端", false);
            return;
        }

        try
        {
            var readArgs = JsonDocument.Parse(
                $"{{\"terminalId\":\"{id}\"}}").RootElement;

            // 命令跑完后再读：这时缓冲里一定有锚点行（Write-Output 不会自己消失）。
            var deadline = DateTime.UtcNow.AddSeconds(20);
            var text = string.Empty;
            while (DateTime.UtcNow < deadline)
            {
                var read = ResultOf(TerminalModule.TerminalRead(readArgs));
                text += read.TryGetProperty("text", out var t) ? (t.GetString() ?? string.Empty) : string.Empty;

                if (manager.TryGet(id, out var probe) && probe.CommandRunning != true &&
                    text.Contains("MARKER-T570", StringComparison.Ordinal))
                {
                    break;
                }

                Thread.Sleep(150);
            }

            Assert("read 拿到了这条命令的输出", text.Contains("MARKER-T570", StringComparison.Ordinal));
            Assert("read 的文本里没有锚点残留（T-570 第五节）",
                !text.Contains(TerminalCommandLifecycle.SentinelPrefix, StringComparison.Ordinal));
        }
        finally
        {
            manager.KillAsync(id).GetAwaiter().GetResult();
        }
    }

    /// <summary>
    /// T-569（2026-12-03 真机回测）：`terminal:list` 的回执有**两种形状**，都得收。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 只认 `{sessions}` 时，壳侧 `adapt()` 拍过来的**裸数组**会被当成「形状不对」→ 直接回
    /// 兜底句 `Failed to list terminals.`。它不抛异常、不改状态，日志里也就那一条 warn,
    /// 现场表现是「壳收到请求后一片空白」。这种缺陷只能靠钉住形状拦住。
    /// </para>
    /// <para>
    /// 断言直接喂两个真实回执：worker 自己的 `{sessions:[...]}`，以及壳侧 `adapt()` 的裸数组。
    /// </para>
    /// </remarks>
    private static void AssertListAcceptsBothReplyShapes()
    {
        // 壳侧 `terminal::handle` 过完 `adapt()` 的样子：裸数组。
        var bare = JsonDocument.Parse(
            "[{\"id\":\"tab-1\",\"title\":\"user tab\",\"owner\":\"user\",\"isRunning\":true}]")
            .RootElement;
        Assert("裸数组回执被当作会话列表（T-569）",
            AgentRuntimeTerminalExecutor.TryGetSessions(bare, out var fromBare, out _));
        Assert("裸数组里读得到 tab",
            fromBare.ValueKind == JsonValueKind.Array && fromBare.GetArrayLength() == 1);
        Assert("裸数组里的 owner 没丢",
            JsonHelpers.GetString(fromBare[0], "owner") == TerminalOwners.User);

        // worker 自己那条 `terminal/list` 的样子。
        var wrapped = JsonDocument.Parse(
            "{\"sessions\":[{\"id\":\"tab-1\",\"title\":\"user tab\",\"owner\":\"user\",\"isRunning\":true}]}")
            .RootElement;
        Assert("`{sessions}` 回执依旧能读（不能修一头坏一头）",
            AgentRuntimeTerminalExecutor.TryGetSessions(wrapped, out var fromWrapped, out _));
        Assert("`{sessions}` 里读得到 tab",
            fromWrapped.ValueKind == JsonValueKind.Array && fromWrapped.GetArrayLength() == 1);

        // 真正的错误回执不能被当成空列表 —— 那会把「后端挂了」伪装成「没 tab」。
        var failed = JsonDocument.Parse("{\"error\":\"后端没起来\"}").RootElement;
        Assert("错误回执不被当成会话列表",
            !AgentRuntimeTerminalExecutor.TryGetSessions(failed, out _, out var reason));
        Assert("错误回执的原因得原样带出", reason == "后端没起来");

        // 空数组是合法结果（一个新 tab 都没有），不能跟错误回执混为一谈。
        var empty = JsonDocument.Parse("[]").RootElement;
        Assert("空数组是合法的空列表",
            AgentRuntimeTerminalExecutor.TryGetSessions(empty, out var fromEmpty, out _) &&
            fromEmpty.GetArrayLength() == 0);
    }

    /// <summary>
    /// T-569：两条建会话入口各自落对 owner，且 `terminal/list` 能把它报出来。
    /// </summary>
    /// <remarks>
    /// 这一组不 spawn pty（用 create 那条纯账本路径），所以任何机器都能跑。
    /// 判据在 handler 层而不在注册表：归属是 **handler 知道的事实**，
    /// 注册表只是被动存着 —— 验注册表等于验一个自己给自己赋值的字段。
    /// </remarks>
    private static void AssertOwnerIsRecordedPerEntryPoint()
    {
        var sessionId = $"owner-{Guid.NewGuid():N}";

        // 渲染层那条：owner 应为 user。不传 command，所以 Create 不会去起 pty。
        // 路径自己转义后塞进字符串：嵌在原始字符串里的 `\\` 会跟定界引号撞车。
        var tempCwd = JsonSerializer.Serialize(Path.GetTempPath());
        var createArgs = JsonDocument.Parse(
            $"{{\"cwd\":{tempCwd},\"sessionId\":\"{sessionId}\",\"title\":\"T569 user tab\"}}").RootElement;

        var created = ResultOf(TerminalModule.InvokeCreate(createArgs, StubContext.Instance)
            .GetAwaiter().GetResult());

        Assert("terminal/create 建出了会话",
            created.TryGetProperty("session", out _) || created.TryGetProperty("id", out _));

        // 注册表里那条会话的 owner 必须是 user。
        var userSession = TerminalModule.Manager.Sessions
            .FirstOrDefault(s => string.Equals(s.SessionId, sessionId, StringComparison.Ordinal));
        Assert("terminal/create 的会话落在账本里", userSession is not null);
        Assert("terminal/create 的 owner 是 user（T-569）", userSession!.Owner == TerminalOwners.User);

        // 无 sessionId 的自由字符串不能被当成合法归属。
        Assert("未知归属不会被冒充成 user", TerminalOwners.Normalize("something-else") == TerminalOwners.Unknown);
        Assert("大小写不敏感", TerminalOwners.Normalize("  AGENT ") == TerminalOwners.Agent);

        TerminalModule.Manager.KillAsync(userSession.Id).GetAwaiter().GetResult();
    }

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

    /// <summary>锚点行是我们塞的脚手架，不该进模型的 tail；但不能顺手吞掉真实输出。</summary>
    /// <remarks>
    /// <para>
    /// **T-573 刀 3：本节已退役（原 <c>AssertStripMarkerRemovesOnlyTheMarkerLine</c>）。**
    /// </para>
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

    /// <summary>
    /// 端到端：同一条命令连发两次，必须是**同一个** terminalId、第二次 `reused:true`，
    /// 且账本里的会话数只 +1。这条直接调 handler，因为坏的就是它。
    /// </summary>
    private static void AssertReuseKeepsOneSession()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — terminal/start reuse not exercised.");
            return;
        }

        var manager = TerminalModule.Manager;
        var sessionId = $"reuse-{Guid.NewGuid():N}";
        var before = manager.Sessions.Count;

        // 长驻命令：哨兵不会出现，所以第二次 start 应当 attach 到仍在跑的那个。
        var args = JsonDocument.Parse($$"""
            {"command":"ping -n 60 127.0.0.1 > nul","sessionId":"{{sessionId}}","title":"T568 reuse","cwd":"{{Path.GetTempPath().Replace("\\", "\\\\")}}"}
            """).RootElement;

        var first = ResultOf(TerminalModule.InvokeStart(args, StubContext.Instance).GetAwaiter().GetResult());
        Assert("第一次 start 成功", first.GetProperty("success").GetBoolean());
        var firstId = first.GetProperty("terminalId").GetString();
        Assert("第一次不是复用", !first.GetProperty("reused").GetBoolean());

        var second = ResultOf(TerminalModule.InvokeStart(args, StubContext.Instance).GetAwaiter().GetResult());

        try
        {
            Assert("第二次 start 成功", second.GetProperty("success").GetBoolean());
            Assert("第二次复用同一个 terminal（T-568 的核心）",
                second.GetProperty("terminalId").GetString() == firstId);
            Assert("第二次回执说 reused:true", second.GetProperty("reused").GetBoolean());
            Assert("账本只多了一个会话", manager.Sessions.Count == before + 1);
            Assert("回执带 note 说明这是 attach",
                second.TryGetProperty("note", out var note) && (note.GetString() ?? string.Empty).Length > 0);

            // T-570 缺陷 2：running 分支才是「真的没动它」，文案必须说 attach，
            // 而且 `commandRunning` 必须为 true。
            var runningNote = second.GetProperty("note").GetString() ?? string.Empty;
            Assert("running 分支的文案说 attach（T-570）",
                runningNote.Contains("already running this command", StringComparison.Ordinal));
            Assert("running 分支回执说 commandRunning:true",
                second.TryGetProperty("commandRunning", out var runningFlag) && runningFlag.GetBoolean());
        }
        finally
        {
            if (!string.IsNullOrEmpty(firstId))
            {
                manager.KillAsync(firstId).GetAwaiter().GetResult();
            }
        }
    }

    /// <summary>
    /// T-570 缺陷 3：慢命令还在跑的时候重发同一条，**不许真的执行两遍**。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 真机复现（2026-12-03 14:3x）：命令要跑 6/10 秒，第二次调用在 2 秒左右就判定「已跑完」，
    /// 于是走 idle 分支重敲，shell 里排进第二条 —— 同一条命令跑了两遍。
    /// </para>
    /// <para>
    /// **判据必须落入口上**（记忆 #61）：坏的不是纯函数算错，而是「回显被当成结束」这个接线错误，
    /// 所以这里要真起 pty、真写命令、真在它跑着的时候再来一发，最后数输出里记号出现了几次。
    /// </para>
    /// <para>
    /// 初次开 pty 时 PSReadLine 还没接管 stdin，**不会产生命令回显** —— 而回显正是缺陷 3 的病灶。
    /// 所以先用一条**快命令**预热让 PSReadLine 接管，再跑**同一条慢命令两次**。
    /// </para>
    /// </remarks>
    private static void AssertSlowCommandDoesNotRunTwice()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — duplicate-run check not exercised.");
            return;
        }

        var manager = TerminalModule.Manager;
        var sessionId = $"dup-{Guid.NewGuid():N}";
        var cwd = Path.GetTempPath().Replace("\\", "\\\\");

        // 预热：让 PSReadLine 接管 stdin（初次开 pty 时不回显，测不出缺陷 3）。
        var warmup = JsonDocument.Parse($$"""
            {"command":"Write-Output DUP-WARM","sessionId":"{{sessionId}}","title":"T570 dup","cwd":"{{cwd}}"}
            """).RootElement;

        var warm = ResultOf(TerminalModule.InvokeStart(warmup, StubContext.Instance).GetAwaiter().GetResult());
        var id = warm.GetProperty("terminalId").GetString();
        if (string.IsNullOrEmpty(id))
        {
            Assert("dup 用例起了终端", false);
            return;
        }

        try
        {
            // 等预热命令跑完（哨兵落地）。
            var warmDeadline = DateTime.UtcNow.AddSeconds(20);
            while (DateTime.UtcNow < warmDeadline)
            {
                if (manager.TryGet(id, out var p) && p.CommandRunning != true) break;
                Thread.Sleep(100);
            }

            // 现在同一个 tab 已经历过一次「回显 + 执行」，PSReadLine 肯定接管了。
            // 记号每跑一遍就多一行，数它就知道跑了几遍。慢到足够在它跑完前再敲一次。
            var args = JsonDocument.Parse($$"""
                {"command":"Start-Sleep -Seconds 5; Write-Output DUP-T570","sessionId":"{{sessionId}}","title":"T570 dup","cwd":"{{cwd}}"}
                """).RootElement;

            var first = ResultOf(TerminalModule.InvokeStart(args, StubContext.Instance).GetAwaiter().GetResult());

            // 第一次慢命令：因预热过，PSReadLine 会回显这条命令（含锚点）。
            // 旧实现靠 Contains 判结束 → 回显一到就误判「跑完了」→ 下面的第二次调用会重敲。
            Thread.Sleep(2000);

            var second = ResultOf(TerminalModule.InvokeStart(args, StubContext.Instance).GetAwaiter().GetResult());
            Assert("dup 用例第二次复用同一 tab", second.GetProperty("terminalId").GetString() == first.GetProperty("terminalId").GetString());

            // 关键：这一次必须认定「它还在跑」，不能走 idle 分支重敲。
            var note = second.TryGetProperty("note", out var n) ? (n.GetString() ?? string.Empty) : string.Empty;
            Assert("慢命令跑到一半重发：仍认成 running，不重敲（T-570 缺陷 3）",
                note.Contains("already running this command", StringComparison.Ordinal));

            // 等足时间，然后把整个缓冲拉出来数记号。
            Thread.Sleep(7000);
            var readArgs = JsonDocument.Parse($"{{\"terminalId\":\"{first.GetProperty("terminalId").GetString()}\"}}").RootElement;
            var all = string.Empty;
            for (var i = 0; i < 20; i++)
            {
                var read = ResultOf(TerminalModule.TerminalRead(readArgs));
                all += read.TryGetProperty("text", out var t) ? (t.GetString() ?? string.Empty) : string.Empty;
                if (CountOf(all, "DUP-T570") >= 2) break;
                Thread.Sleep(200);
            }

            // 每遍执行会把记号打在**输出行**（回显里是带引号的命令文本，不是这个记号）。
            Assert("同一条慢命令只被执行了一遍（T-570 缺陷 3）", CountOf(all, "DUP-T570") <= 1);
            Assert("那遍执行确实跑完了", CountOf(all, "DUP-T570") == 1);
        }
        finally
        {
            if (!string.IsNullOrEmpty(id)) manager.KillAsync(id).GetAwaiter().GetResult();
        }
    }

    private static int CountOf(string text, string needle)
    {
        var count = 0;
        var at = 0;
        while (true)
        {
            var next = text.IndexOf(needle, at, StringComparison.Ordinal);
            if (next < 0) return count;
            count += 1;
            at = next + needle.Length;
        }
    }

    /// <summary>
    /// T-570 缺陷 2：idle 分支（命令已跑完、往同一 shell 重敲）的回执**不能说假话**。
    /// </summary>
    /// <remarks>
    /// 旧实现在 `SubmitCommandAsync` **之后**才去读 `CommandRunning`，而那时它已被置回 true，
    /// 于是永远命中「attached」那句 —— 回执说没动它，实际上刚重敲了一遍。
    /// 判据就落在回执文案与 `commandRunning` 上，因为这正是模型会读的东西。
    /// </remarks>
    private static void AssertIdleBranchReportsTruthfully()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — idle reuse not exercised.");
            return;
        }

        var manager = TerminalModule.Manager;
        var sessionId = $"idle-{Guid.NewGuid():N}";
        var cwd = Path.GetTempPath().Replace("\\", "\\\\");

        // 短命令：第一次跑完（哨兵出现），第二次应当往同一个 shell 重敲。
        var args = JsonDocument.Parse($$"""
            {"command":"Write-Output IDLE-T570","sessionId":"{{sessionId}}","title":"T570 idle","cwd":"{{cwd}}"}
            """).RootElement;

        var first = ResultOf(TerminalModule.InvokeStart(args, StubContext.Instance).GetAwaiter().GetResult());
        var id = first.GetProperty("terminalId").GetString();

        try
        {
            Assert("idle 用例第一次新建", !first.GetProperty("reused").GetBoolean());

            // 等命令跑完（哨兵落地）。给定宽，不靠固定 sleep 碰运气。
            var deadline = DateTime.UtcNow.AddSeconds(20);
            while (DateTime.UtcNow < deadline)
            {
                if (manager.TryGet(id!, out var probe) && probe.CommandRunning != true) break;
                Thread.Sleep(100);
            }

            var second = ResultOf(TerminalModule.InvokeStart(args, StubContext.Instance).GetAwaiter().GetResult());
            Assert("idle 用例第二次复用同一 tab", second.GetProperty("terminalId").GetString() == id);
            Assert("idle 用例第二次 reused:true", second.GetProperty("reused").GetBoolean());

            // 核心：不能再说「已 attach、没动它」。
            var note = second.GetProperty("note").GetString() ?? string.Empty;
            Assert("idle 分支的文案不说 attach（T-570 缺陷 2）",
                !note.Contains("already running this command", StringComparison.Ordinal));
            Assert("idle 分支明说重敲了一遍",
                note.Contains("typed into the existing shell again", StringComparison.Ordinal));

            // `commandRunning` 不能报 true —— 那是 running 分支的语义。
            var reportsRunning = second.TryGetProperty("commandRunning", out var flag) &&
                                 flag.ValueKind == JsonValueKind.True;
            Assert("idle 分支不谎报 commandRunning:true", !reportsRunning);
        }
        finally
        {
            if (!string.IsNullOrEmpty(id)) manager.KillAsync(id).GetAwaiter().GetResult();
        }
    }

    /// <summary>
    /// T-570 缺陷 1：`list` 默认只列本会话，`all: true` 才全列。
    /// </summary>
    /// <remarks>
    /// 旧实现的 `sessionId` 取自 `call.Input`，而 schema 不暴露它 → 恒空 → 过滤永假 →
    /// `all` 形同虚设。现在改为回落 `runParameters`。判据直接钉在**过滤函数**上：
    /// 它才是决定「列不列」的那一行，而不是上层怎么取参数。
    /// </remarks>
    private static void AssertListFiltersBySession()
    {
        var mine = JsonDocument.Parse(
            "{\"id\":\"tab-mine\",\"sessionId\":\"S1\",\"owner\":\"agent\"}").RootElement;
        var other = JsonDocument.Parse(
            "{\"id\":\"tab-other\",\"sessionId\":\"S2\",\"owner\":\"user\"}").RootElement;

        Assert("本会话的 tab 会被列出",
            AgentRuntimeTerminalExecutor.ShouldListSession(mine, all: false, sessionId: "S1"));
        Assert("别的会话的 tab 默认不列（T-570 缺陷 1）",
            !AgentRuntimeTerminalExecutor.ShouldListSession(other, all: false, sessionId: "S1"));
        Assert("`all: true` 才全列",
            AgentRuntimeTerminalExecutor.ShouldListSession(other, all: true, sessionId: "S1"));

        // 用户在面板里开的 tab，归属仍是本会话时 **必须** 看得到 —— 不按 owner 筛。
        var userMine = JsonDocument.Parse(
            "{\"id\":\"tab-u\",\"sessionId\":\"S1\",\"owner\":\"user\"}").RootElement;
        Assert("不按 owner 筛：用户开的 tab 本会话依然可见",
            AgentRuntimeTerminalExecutor.ShouldListSession(userMine, all: false, sessionId: "S1"));

        // 没有会话 id 可依据时宁多勿漏，不能静默返回空列表。
        Assert("无会话 id 时不全筛掉",
            AgentRuntimeTerminalExecutor.ShouldListSession(other, all: false, sessionId: null));
        Assert("空串等同无会话 id",
            AgentRuntimeTerminalExecutor.ShouldListSession(other, all: false, sessionId: "  ".Trim()));
    }

    private static JsonElement ResultOf(WorkerResponse response)
        => JsonDocument.Parse(response.ToJsonBytes(null)).RootElement.GetProperty("result");

    /// <summary>
    /// 转发到 <see cref="Program.Assert"/> —— **计数必须只有一份**（T-569 教训：
    /// 本类曾经自带一个同名私有 Assert，断言真跑但一条都不计入总数）。
    /// </summary>
    private static void Assert(string name, bool ok) => Program.Assert(name, ok);
}
