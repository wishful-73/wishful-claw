using WishfulClaw.Agent;

namespace WishfulClaw.CompactionSnapshotRegressionTests;

/// <summary>
/// T-709：摘要 prompt 不得再鼓励穷举「长期约束」，并明确旧 &lt;compaction-summary&gt;
/// 是背景不是用户发言、不得照抄其约束清单（否则模型每轮把上一份摘要的约束块原样继承，
/// 过期条目永远去不掉）。
/// </summary>
internal static class SummaryPromptChecks
{
    private static int _passed;

    public static void Run()
    {
        var prompt = ContextCompression.SummarySystemPrompt;

        Assert(!prompt.Contains("Be exhaustive", StringComparison.Ordinal),
            "摘要 prompt 不再含 Be exhaustive");
        Assert(!prompt.Contains("prefer over- to under-including", StringComparison.Ordinal),
            "摘要 prompt 不再含 prefer over- to under-including");
        Assert(prompt.Contains("do not copy its constraints list forward", StringComparison.Ordinal),
            "摘要 prompt 明确不得照抄旧摘要的约束清单");
        Assert(prompt.Contains("An earlier <compaction-summary> in the transcript is background", StringComparison.Ordinal),
            "摘要 prompt 明确旧 <compaction-summary> 是背景不是用户发言");
        Assert(prompt.Contains("never reproduce its sections or lists verbatim", StringComparison.Ordinal),
            "摘要 prompt 规则段禁止原样复述旧摘要章节");

        Console.WriteLine($"Summary prompt checks passed: {_passed}");
    }

    private static void Assert(bool condition, string name)
    {
        if (!condition)
            throw new InvalidOperationException($"Summary prompt check failed: {name}");
        _passed++;
    }
}
