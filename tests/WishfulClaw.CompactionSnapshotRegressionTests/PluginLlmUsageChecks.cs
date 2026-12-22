using System.Text.Json;
using WishfulClaw.Agent;

namespace WishfulClaw.CompactionSnapshotRegressionTests;

/// <summary>
/// T-659：插件模型（plugin-llm）的 usage 必须映射出 <c>ContextTokens</c> ——
/// 否则 AgentLoop 不刷新 <c>lastInputTokens</c>，自动上下文压缩永不触发。
///
/// 口径：<c>ContextTokens = input + cacheRead + cacheWrite</c>（dsh 三字段 disjoint，缺省按 0）；
/// <c>cacheWriteTokens</c> 同时映射到 <c>CacheCreationTokens</c>；缺一半仍返回 null，不补零。
/// </summary>
internal static class PluginLlmUsageChecks
{
    private static int _passed;

    public static void Run()
    {
        StandardKeysFillContextTokens();
        AliasKeysFillContextTokens();
        CacheFieldsJoinContextTokens();
        IncompleteUsageReturnsNull();
        MissingOrNonObjectUsageReturnsNull();
        UsageSurvivesWireRoundTrip();

        Console.WriteLine($"Plugin-llm usage checks passed: {_passed}");
    }

    private static void StandardKeysFillContextTokens()
    {
        using var doc = JsonDocument.Parse(
            """{"type":"usage","usage":{"inputTokens":1234,"outputTokens":56}}""");
        var usage = PluginLlmProvider.ReadUsage(doc.RootElement);
        Assert(usage is not null, "standard keys: usage is read");
        AssertEqual(1234, usage!.InputTokens, "standard keys: InputTokens stays raw input");
        AssertEqual(56, usage.OutputTokens, "standard keys: OutputTokens stays raw output");
        AssertEqual(1234, usage.ContextTokens, "standard keys: ContextTokens equals input when no cache fields");
    }

    private static void AliasKeysFillContextTokens()
    {
        using var doc = JsonDocument.Parse(
            """{"type":"usage","usage":{"promptTokens":789,"completionTokens":12}}""");
        var usage = PluginLlmProvider.ReadUsage(doc.RootElement);
        Assert(usage is not null, "alias keys: usage is read");
        AssertEqual(789, usage!.InputTokens, "alias keys: promptTokens maps to InputTokens");
        AssertEqual(12, usage.OutputTokens, "alias keys: completionTokens maps to OutputTokens");
        AssertEqual(789, usage.ContextTokens, "alias keys: ContextTokens equals promptTokens");
    }

    private static void CacheFieldsJoinContextTokens()
    {
        using var doc = JsonDocument.Parse(
            """{"type":"usage","usage":{"inputTokens":1000,"outputTokens":20,"reasoningTokens":7,"cacheReadTokens":300,"cacheWriteTokens":50}}""");
        var usage = PluginLlmProvider.ReadUsage(doc.RootElement);
        Assert(usage is not null, "cache fields: usage is read");
        AssertEqual(1000, usage!.InputTokens, "cache fields: InputTokens stays raw input (no cache added)");
        AssertEqual(20, usage.OutputTokens, "cache fields: OutputTokens stays raw");
        AssertEqual(7, usage.ReasoningTokens, "cache fields: ReasoningTokens kept");
        AssertEqual(300, usage.CacheReadTokens, "cache fields: CacheReadTokens kept");
        AssertEqual(50, usage.CacheCreationTokens, "cache fields: cacheWriteTokens maps to CacheCreationTokens");
        AssertEqual(1350, usage.ContextTokens, "cache fields: ContextTokens = input + cacheRead + cacheWrite");
    }

    private static void IncompleteUsageReturnsNull()
    {
        using var noOutput = JsonDocument.Parse("""{"type":"usage","usage":{"inputTokens":1234}}""");
        Assert(PluginLlmProvider.ReadUsage(noOutput.RootElement) is null, "missing output: returns null (no zero fill)");

        using var noInput = JsonDocument.Parse("""{"type":"usage","usage":{"outputTokens":56}}""");
        Assert(PluginLlmProvider.ReadUsage(noInput.RootElement) is null, "missing input: returns null (no zero fill)");

        using var onlyCache = JsonDocument.Parse("""{"type":"usage","usage":{"cacheReadTokens":300}}""");
        Assert(PluginLlmProvider.ReadUsage(onlyCache.RootElement) is null, "only cache: returns null");
    }

    private static void MissingOrNonObjectUsageReturnsNull()
    {
        using var text = JsonDocument.Parse("""{"type":"text-delta","text":"hi"}""");
        Assert(PluginLlmProvider.ReadUsage(text.RootElement) is null, "no usage property: returns null");

        using var scalar = JsonDocument.Parse("""{"type":"usage","usage":"nope"}""");
        Assert(PluginLlmProvider.ReadUsage(scalar.RootElement) is null, "non-object usage: returns null");
    }

    private static void UsageSurvivesWireRoundTrip()
    {
        using var doc = JsonDocument.Parse(
            """{"type":"usage","usage":{"inputTokens":1000,"outputTokens":20,"cacheReadTokens":300,"cacheWriteTokens":50}}""");
        var usage = PluginLlmProvider.ReadUsage(doc.RootElement);
        Assert(usage is not null, "round trip: usage is read");

        var message = new AgentRuntimeChatMessage("assistant", "ok", [], []);
        var wire = AgentLoop.CreateAssistantWireMessage(message, usage);
        var found = AgentLoop.FindRecentContextUsage(new[] { wire });
        AssertEqual(1350, found, "round trip: contextTokens written to the wire and read back by AgentLoop");
    }

    // ── Assertions ─────────────────────────────────────────────────────────

    private static void Assert(bool condition, string name)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"Plugin-llm usage check failed: {name}");
        }

        _passed++;
    }

    private static void AssertEqual(object? expected, object? actual, string name)
    {
        if (!Equals(expected, actual))
        {
            throw new InvalidOperationException(
                $"Plugin-llm usage check failed: {name}\r\n  expected: {expected ?? "<null>"}\r\n  actual:   {actual ?? "<null>"}");
        }

        _passed++;
    }
}
