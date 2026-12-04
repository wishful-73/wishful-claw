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
/// <item>账本层：复用/新建这件事实有没有被如实记下（`CommandRunning` 已随 T-584 退役）。</item>
/// </list>
/// <para>
/// 判据必须落在**出问题的那个入口**（记忆 #61）：报告来自 agent 的 `terminal:start`，
/// 所以第 2 组直接调 `TerminalModule.TerminalStart`，不拿渲染层的 `terminal:create` 验收。
/// </para>
/// </remarks>
internal static partial class TerminalReuseChecks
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
        AssertIsPowerShellReadsTheFileName();
        AssertOwnerIsRecordedPerEntryPoint();
        AssertReuseIsDecidedByParameter();
        AssertWriteNoteDoesNotClaimFinished();
        AssertListAcceptsBothReplyShapes();
        AssertListFiltersBySession();
        AssertReadKeepsMarkerOutOfText();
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
    private static void AssertReadKeepsMarkerOutOfText()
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

            // 命令跑完后再读：这时缓冲里一定有这条输出（Write-Output 不会自己消失）。
            var deadline = DateTime.UtcNow.AddSeconds(20);
            var text = string.Empty;
            while (DateTime.UtcNow < deadline)
            {
                var read = ResultOf(TerminalModule.TerminalRead(readArgs));
                text += read.TryGetProperty("text", out var t) ? (t.GetString() ?? string.Empty) : string.Empty;

                // 判据只看输出里有没有那个记号：它一旦出现就说明命令已执行完，
                // 无须再问“跑完了没”（那个启发式已不参与任何决策）。
                if (text.Contains("MARKER-T570", StringComparison.Ordinal)) break;

                Thread.Sleep(150);
            }

            Assert("read 拿到了这条命令的输出", text.Contains("MARKER-T570", StringComparison.Ordinal));            // T-573 刀 5：锚点已不再写进 shell，所以这里不可能出现。留着这条是为了防回潮 ——
            // 哪天有人又想往命令尾巴上拼标记，这一行会立刻报。
            Assert("read 的文本里没有锚点残留（T-570 第五节）",
                !text.Contains("__WC_DONE_", StringComparison.Ordinal));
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

    // 纯函数组（包装 / 识别 / token 形态 / 壳名判定）已搬到 `TerminalCommandLifecycleChecks.cs`（T-568）。
    // 拆的依据是「要不要真 ConPTY」：这里全部带 `PtyBackend.IsSupported` 跳过分支，
    // 留在本文件会让没有 pty 的机器把纯函数那几十条也一起跳掉 —— 数字好看，覆盖是空的。

    /// <summary>
    /// T-573 刀 6（老大 2026-12-03 17:48）：**是否复用由参数决定，不猜命令在不在跑。**
    /// </summary>
    /// <remarks>
    /// <para>
    /// 这条换掉了原先三组（同命令 attach / idle 重敲 / 慢命令不重跑），因为那三组测的是
    /// 「我们猜得对不对」，而现在我们**不猜了**。带 `terminalId` 就写进去，不带就新建 ——
    /// 两句话就能说清，所以两条断言就够。
    /// </para>
    /// <para>
    /// 断言的真正内容：① 不带 id 时**必须**拿到一个不同的新 tab（否则 agent 无法并发开两个）；
    /// ② 带了 id 时**必须**写进那一个，且命令只执行一遍（回执的 tail 里有记号，没有第二份）。
    /// </para>
    /// <para>
    /// 判据落在 `TerminalModule.TerminalStart`（记忆 #61）：报告来自 agent 的 `terminal:start`，
    /// 不是渲染层的 `terminal:create` —— 后者从没坏过。
    /// </para>
    /// </remarks>
    private static void AssertReuseIsDecidedByParameter()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — terminal/start reuse not exercised.");
            return;
        }

        var manager = TerminalModule.Manager;
        var sessionId = $"param-{Guid.NewGuid():N}";
        var cwd = JsonSerializer.Serialize(Path.GetTempPath());
        var before = manager.Sessions.Count;
        string? firstId = null;
        string? secondId = null;

        try
        {
            // ① 不带 terminalId：必须新建。两条不同的长驻命令并发开两个 tab 是**正常需求**
            // （T-572 已因此撤销），所以这里两句不同命令都应该拿到不同的 id。
            var one = JsonDocument.Parse(
                $"{{\"command\":\"ping -n 60 127.0.0.1 > nul\",\"sessionId\":\"{sessionId}\",\"title\":\"param a\",\"cwd\":{cwd}}}")
                .RootElement;
            var two = JsonDocument.Parse(
                $"{{\"command\":\"ping -n 61 127.0.0.1 > nul\",\"sessionId\":\"{sessionId}\",\"title\":\"param b\",\"cwd\":{cwd}}}")
                .RootElement;

            var first = ResultOf(TerminalModule.InvokeStart(one, StubContext.Instance).GetAwaiter().GetResult());
            firstId = first.GetProperty("terminalId").GetString();
            Assert("不带 terminalId 的 start 成功", first.GetProperty("success").GetBoolean());
            Assert("第一次不是复用", !first.GetProperty("reused").GetBoolean());

            var fresh = ResultOf(TerminalModule.InvokeStart(two, StubContext.Instance).GetAwaiter().GetResult());
            secondId = fresh.GetProperty("terminalId").GetString();
            Assert("不带 terminalId 的第二次仍是新 tab（并发开两个没毛病，T-572）",
                !string.IsNullOrEmpty(secondId) && secondId != firstId);
            Assert("账本多了两个会话", manager.Sessions.Count == before + 2);

            // ② 带了 terminalId：必须写进那一个，不再新建。
            var countBeforeWrite = manager.Sessions.Count;
            var into = JsonDocument.Parse(
                $"{{\"command\":\"Write-Output PARAM-T573\",\"terminalId\":\"{firstId}\"," +
                $"\"sessionId\":\"{sessionId}\",\"title\":\"param a\",\"cwd\":{cwd}}}")
                .RootElement;

            var written = ResultOf(TerminalModule.InvokeStart(into, StubContext.Instance).GetAwaiter().GetResult());
            Assert("带 terminalId 的 start 成功", written.GetProperty("success").GetBoolean());
            Assert("带 terminalId 写进同一个 tab（T-573 刀 6 的全部）",
                written.GetProperty("terminalId").GetString() == firstId);
            Assert("带 terminalId 时回执说 reused:true", written.GetProperty("reused").GetBoolean());
            Assert("带 terminalId 不会再多一个会话", manager.Sessions.Count == countBeforeWrite);

            // ③ 不存在的 id：必须如实报错，不能静默新建一个（那会让调用方以为写进了旧 tab）。
            var ghost = JsonDocument.Parse(
                $"{{\"command\":\"Write-Output X\",\"terminalId\":\"term-does-not-exist\"," +
                $"\"sessionId\":\"{sessionId}\",\"cwd\":{cwd}}}")
                .RootElement;
            var ghostResult = ResultOf(TerminalModule.InvokeStart(ghost, StubContext.Instance).GetAwaiter().GetResult());
            Assert("不存在的 terminalId 回 success:false", !ghostResult.GetProperty("success").GetBoolean());
            Assert("不存在的 terminalId 不会静默新建", manager.Sessions.Count == countBeforeWrite);
        }
        finally
        {
            foreach (var id in new[] { firstId, secondId })
            {
                if (!string.IsNullOrEmpty(id)) manager.KillAsync(id).GetAwaiter().GetResult();
            }
        }
    }

    /// <summary>
    /// T-573 刀 6：回执的 `note` **不能断言命令已经跑完** —— 我们根本不知道。
    /// </summary>
    /// <remarks>
    /// 老大 2026-12-03 17:45 实测到的原话：「实际在跑的命令，回执却写 "The command had
    /// finished in this terminal…"」。那是以猜为实，会误导下一轮。现在只允许说「写进去了」。
    /// </remarks>
    private static void AssertWriteNoteDoesNotClaimFinished()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — write note not exercised.");
            return;
        }

        var manager = TerminalModule.Manager;
        var sessionId = $"note-{Guid.NewGuid():N}";
        var cwd = JsonSerializer.Serialize(Path.GetTempPath());
        string? id = null;

        try
        {
            var create = JsonDocument.Parse(
                $"{{\"command\":\"Write-Output NOTE-WARM\",\"sessionId\":\"{sessionId}\",\"cwd\":{cwd}}}")
                .RootElement;
            id = ResultOf(TerminalModule.InvokeStart(create, StubContext.Instance).GetAwaiter().GetResult())
                .GetProperty("terminalId").GetString();

            var into = JsonDocument.Parse(
                $"{{\"command\":\"Write-Output NOTE-T573\",\"terminalId\":\"{id}\"," +
                $"\"sessionId\":\"{sessionId}\",\"cwd\":{cwd}}}")
                .RootElement;
            var written = ResultOf(TerminalModule.InvokeStart(into, StubContext.Instance).GetAwaiter().GetResult());
            var note = written.TryGetProperty("note", out var n) ? (n.GetString() ?? string.Empty) : string.Empty;

            Assert("写进旧 tab 的回执带 note", note.Length > 0);
            Assert("note 不说「已经跑完」（T-573 刀 6）",
                !note.Contains("had finished", StringComparison.OrdinalIgnoreCase));
            Assert("note 不说「attached」（我们没 attach）",
                !note.Contains("attached", StringComparison.OrdinalIgnoreCase));
            Assert("note 明说没检查它是否还在跑",
                note.Contains("was not checked", StringComparison.OrdinalIgnoreCase));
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
