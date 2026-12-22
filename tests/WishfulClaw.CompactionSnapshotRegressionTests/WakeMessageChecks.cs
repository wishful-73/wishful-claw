using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.CompactionSnapshotRegressionTests;

/// <summary>
/// T-708：回执（后台子 agent / 终端长任务）写库与发给模型的 role 也是 user（刻意设计，
/// 模型要把它当用户陈述读），但压缩 / 召回链路必须把它和用户自己发的话分开。这里钉住
/// C# 侧判据与各漏接点：
///   - meta.messageKind 主判据 + 正文前缀老数据兜底；
///   - wire 读写（ReadConversation / ConvertToWireMessage）把 messageKind 带过去；
///   - 压缩：transcript 截断、不选作用户快照、不进 kept、不钉首轮；
///   - 记忆召回：查询词跳过回执。
/// </summary>
internal static class WakeMessageChecks
{
    private static int _passed;

    public static void Run()
    {
        using var providerDoc = JsonDocument.Parse("{\"contextLength\":200000}");
        var provider = providerDoc.RootElement;

        // ── 判据：meta 主判据 + 前缀兜底 ──
        var bgByMeta = new AgentRuntimeChatMessage("user", "普通文本（没有信封前缀）", [], [],
            MessageKind: ContextCompression.MessageKindBackgroundWake);
        Assert(ContextCompression.IsWakeMessage(bgByMeta), "meta.messageKind 后台回执 → IsWakeMessage");

        var termByMeta = new AgentRuntimeChatMessage("user", "普通文本", [], [],
            MessageKind: ContextCompression.MessageKindTerminalWake);
        Assert(ContextCompression.IsWakeMessage(termByMeta), "meta.messageKind 终端回执 → IsWakeMessage");

        var bgLegacy = new AgentRuntimeChatMessage("user",
            "[Background Sub-Agent Completed]\n  ID: call_00_x\n\nReport:\n...", [], []);
        Assert(ContextCompression.IsWakeMessage(bgLegacy), "老数据：后台回执前缀（大小写不敏感）→ IsWakeMessage");

        var termLegacy = new AgentRuntimeChatMessage("user",
            "[Terminal task ended]: dev-server\nterminalId: t1\n\n...", [], []);
        Assert(ContextCompression.IsWakeMessage(termLegacy), "老数据：终端回执前缀 → IsWakeMessage");

        var realUser = AgentRuntimeChatMessage.User("帮我看下这个 bug");
        Assert(!ContextCompression.IsWakeMessage(realUser), "真实用户消息不是回执");
        var assistant = new AgentRuntimeChatMessage("assistant", "[Background Sub-Agent Completed]", [], []);
        Assert(!ContextCompression.IsWakeMessage(assistant), "assistant 消息即使带前缀也不是回执");

        // ── wire 读：meta.messageKind 进 MessageKind ──
        using var wireDoc = JsonDocument.Parse(
            "{\"role\":\"user\",\"content\":\"hello\",\"meta\":{\"messageKind\":\"background-subagent-wake\"}}");
        var parsed = AgentLoop.ReadConversation(new[] { wireDoc.RootElement });
        AssertEqual(ContextCompression.MessageKindBackgroundWake, parsed[0].MessageKind,
            "ReadConversation 读 meta.messageKind");
        Assert(ContextCompression.IsWakeMessage(parsed[0]), "读出来的消息按 messageKind 判为回执");

        using var plainWireDoc = JsonDocument.Parse("{\"role\":\"user\",\"content\":\"hello\"}");
        var parsedPlain = AgentLoop.ReadConversation(new[] { plainWireDoc.RootElement });
        AssertEqual<string?>(null, parsedPlain[0].MessageKind, "无 meta 的 wire 消息 MessageKind 为 null");

        // ── wire 写（restore）：entity.Meta.messageKind → wire meta.messageKind ──
        var entity = new MessageEntity
        {
            Id = "m-wake",
            Role = "user",
            Content = "hello",
            Meta = "{\"messageKind\":\"background-subagent-wake\"}"
        };
        var converted = SessionRestoreTools.ConvertToWireMessage(entity);
        AssertEqual(ContextCompression.MessageKindBackgroundWake,
            ContextCompression.ReadMessageKind(converted),
            "ConvertToWireMessage 把 messageKind 写回 wire meta");
        var roundTrip = AgentLoop.ReadConversation(new[] { converted });
        Assert(ContextCompression.IsWakeMessage(roundTrip[0]),
            "restore → wire → ReadConversation 后仍是回执");

        var realEntity = new MessageEntity { Id = "m-user", Role = "user", Content = "hello", Meta = "{\"foo\":1}" };
        var realConverted = SessionRestoreTools.ConvertToWireMessage(realEntity);
        AssertEqual<string?>(null, ContextCompression.ReadMessageKind(realConverted),
            "普通消息不会平白多出 meta.messageKind");

        // ── 压缩 transcript：回执截断（2000 字符档） ──
        var longReport = "[Background Sub-Agent Completed]\n  ID: call_00_x\n\nReport:\n" + new string('报', 6000);
        var longWake = new AgentRuntimeChatMessage("user", longReport, [], [],
            MessageKind: ContextCompression.MessageKindBackgroundWake);
        var transcript = ContextCompression.RenderTranscript(new[] { longWake });
        Assert(transcript.Contains("…[truncated]", StringComparison.Ordinal),
            "fold 区的回执在 transcript 里被截断");
        Assert(transcript.Length < longReport.Length / 2,
            "回执 transcript 远短于原文（不吃掉 400K 摘要预算）");

        var shortUserTranscript = ContextCompression.RenderTranscript(
            new[] { AgentRuntimeChatMessage.User(new string('a', 5000)) });
        Assert(!shortUserTranscript.Contains("…[truncated]", StringComparison.Ordinal),
            "真实用户消息的 transcript 不受回执截断影响");

        // ── 压缩分区：回执进 fold，不进 kept ──
        var wakeShort = new AgentRuntimeChatMessage("user", "[Background Sub-Agent Completed]\n  ID: x", [], []);
        var realShort = AgentRuntimeChatMessage.User("真实用户的一句话");
        var (kept, fold) = ContextCompression.PartitionFold(
            new List<AgentRuntimeChatMessage> { realShort, wakeShort }, provider);
        Assert(kept.Count == 1 && kept[0].Text == realShort.Text, "PartitionFold：真实小用户轮仍进 kept");
        Assert(fold.Count == 1 && fold[0].Text == wakeShort.Text, "PartitionFold：回执进 fold（被摘要吸收）");

        // ── 首轮钉住：回执不当首条用户轮 ──
        var convWithWakeFirst = new List<AgentRuntimeChatMessage>
        {
            new("system", "system prompt", [], []),
            wakeShort,
            realShort
        };
        AssertEqual(1, ContextCompression.PinnedPrefixLen(convWithWakeFirst, provider),
            "PinnedPrefixLen：首轮是回执时不钉住");

        // ── 用户快照：回执不当「用户最后说的话」 ──
        var snapshot = ContextCompression.FindLatestUserSnapshot(
            new List<AgentRuntimeChatMessage> { realShort, wakeShort });
        Assert(snapshot is not null && snapshot.Text == realShort.Text,
            "FindLatestUserSnapshot：尾部是回执时取上一条真实用户消息");
        var onlyWake = ContextCompression.FindLatestUserSnapshot(new List<AgentRuntimeChatMessage> { wakeShort });
        Assert(onlyWake is null, "FindLatestUserSnapshot：只有回执时返回 null");

        // ── 记忆召回查询词：跳过回执与工具结果轮 ──
        var recallText = AgentLoop.FindLatestRealUserMessageText(
            new List<AgentRuntimeChatMessage> { realShort, wakeShort });
        AssertEqual(realShort.Text, recallText, "MemoryRecall 查询词跳过尾部回执");

        using var okDoc = JsonDocument.Parse("\"ok\"");
        var toolResultTurn = AgentRuntimeChatMessage.UserToolResults(
            new List<AgentRuntimeToolResult> { new("tu_1", okDoc.RootElement.Clone(), null) });
        var recallAfterTool = AgentLoop.FindLatestRealUserMessageText(
            new List<AgentRuntimeChatMessage> { realShort, toolResultTurn, wakeShort });
        AssertEqual(realShort.Text, recallAfterTool, "MemoryRecall 查询词跳过工具结果轮与回执");

        // ── T-708 后续：压缩摘要也不是用户发的话（召回 / 瞬态注入同样跳过） ──
        var summary = AgentRuntimeChatMessage.User("<compaction-summary>\n摘要正文\n</compaction-summary>");
        Assert(ContextCompression.IsCompactionSummary(summary), "摘要前缀 → IsCompactionSummary");
        Assert(!ContextCompression.IsRealUserTurn(summary), "压缩摘要不是真实用户轮");
        Assert(ContextCompression.IsRealUserTurn(realShort), "真实用户消息是真实用户轮");
        Assert(!ContextCompression.IsRealUserTurn(wakeShort), "回执不是真实用户轮");
        Assert(!ContextCompression.IsRealUserTurn(toolResultTurn), "工具结果轮不是真实用户轮");

        // 手动压缩（摘要落在尾部）+ 回执唤醒轮：查询词不得变成整段摘要
        var recallAfterSummary = AgentLoop.FindLatestRealUserMessageText(
            new List<AgentRuntimeChatMessage> { realShort, summary });
        AssertEqual(realShort.Text, recallAfterSummary, "MemoryRecall 查询词跳过尾部压缩摘要");
        var recallAfterSummaryAndWake = AgentLoop.FindLatestRealUserMessageText(
            new List<AgentRuntimeChatMessage> { realShort, summary, wakeShort });
        AssertEqual(realShort.Text, recallAfterSummaryAndWake, "MemoryRecall 查询词跳过尾部摘要+回执");
        var recallOnlySummary = AgentLoop.FindLatestRealUserMessageText(
            new List<AgentRuntimeChatMessage> { summary });
        Assert(recallOnlySummary is null, "MemoryRecall 查询词：只有摘要时返回 null");

        // 瞬态注入挂载点：摘要不挂 <current_time>，挂到前一条真实用户消息上
        using var injectState = new AgentRuntimeRunState("run-wake-checks", "session-wake-checks");
        var injectConversation = new List<AgentRuntimeChatMessage> { realShort, summary };
        AgentLoop.InjectTransientPrefix(injectConversation, injectState);
        Assert(!injectConversation[1].Text.Contains("<current_time>", StringComparison.Ordinal),
            "InjectTransientPrefix：压缩摘要不被挂瞬态块");
        Assert(injectConversation[0].Text.Contains("<current_time>", StringComparison.Ordinal),
            "InjectTransientPrefix：瞬态块挂到真实用户消息上");

        Console.WriteLine($"Wake message checks passed: {_passed}");
    }

    private static void Assert(bool condition, string name)
    {
        if (!condition)
            throw new InvalidOperationException($"Wake message check failed: {name}");
        _passed++;
    }

    private static void AssertEqual<T>(T expected, T actual, string name)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
            throw new InvalidOperationException($"{name}: expected={expected}, actual={actual}");
        _passed++;
    }
}
