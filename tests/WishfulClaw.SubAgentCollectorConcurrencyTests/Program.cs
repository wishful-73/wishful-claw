using System.Text.Json;
using WishfulClaw.Agent;

namespace WishfulClaw.SubAgentCollectorConcurrencyTests;

/// <summary>
/// T-630 回归：`SubAgentRunCollector` 的写者不止一个，读者却在同一时刻枚举。
///
/// 真实现场（2026-12-11）：子 agent 的工具是并行执行的（`maxParallelTools` 默认 3，
/// 子 agent 原样继承），每个工具任务各自 emit `tool_call_start` / `tool_call_result`
/// → 同一个 collector 的 `ObserveAsync` 被多线程进入；而 `ProgressChanged` 的订阅者
/// （`SubAgentExecutor.cs:307-309` → `BuildToolCallEntries` 的 `foreach`）恰好在这时
/// 遍历 `ToolCallSummaries` —— 旧实现返回的是裸 `List` 的**引用**，于是 Add 与 foreach
/// 撞车，抛 `InvalidOperation_EnumFailedVersion`，整轮结论归零（15 次 / 45 次调用两次）。
///
/// 修复口径：写一律进锁，读一律拿锁内快照。这两件事都必须有断言守着。
/// </summary>
internal static class Program
{
    private static int _checks;

    public static async Task<int> Main()
    {
        try
        {
            await RunParallelObserveSuiteAsync();
            await RunSnapshotImmutabilitySuiteAsync();
            Console.WriteLine($"sub-agent collector concurrency checks passed ({_checks} assertions).");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"sub-agent collector concurrency test failed: {ex}");
            return 1;
        }
    }

    /// <summary>
    /// 崩溃现场复刻：多线程写 + 多线程枚举同时进行。修复前这里必抛
    /// `InvalidOperation_EnumFailedVersion`。
    /// </summary>
    private static async Task RunParallelObserveSuiteAsync()
    {
        const int writers = 4;
        const int perWriter = 500;

        var collector = new SubAgentRunCollector();
        var progressCallbacks = 0;

        // 与 SubAgentExecutor.cs:307-309 同形：订阅者一拿到摘要就 foreach。
        collector.ProgressChanged = () =>
        {
            var snapshot = collector.ToolCallSummaries;
            foreach (var entry in snapshot)
            {
                _ = entry.Status;
            }
            Interlocked.Increment(ref progressCallbacks);
        };

        var tasks = new List<Task>();
        for (var w = 0; w < writers; w++)
        {
            var writerIndex = w;
            tasks.Add(Task.Run(async () =>
            {
                for (var i = 0; i < perWriter; i++)
                {
                    var id = $"call-{writerIndex}-{i}";
                    await collector.ObserveAsync(ToolCallStart(id));
                    // 与真实路径一致：文本流写 `_textParts`、结果写摘要，都在并发下发生。
                    await collector.ObserveAsync(TextDelta("delta "));
                    await collector.ObserveAsync(ToolCallResult(id));
                    _ = collector.GetFinalOutput();
                }
            }));
        }

        // 一条专门的读线程：高频枚举摘要 + 读计数，模拟状态查询与进度回调的叠加。
        var stopReading = 0;
        var reader = Task.Run(() =>
        {
            while (Volatile.Read(ref stopReading) == 0)
            {
                var snapshot = collector.ToolCallSummaries;
                foreach (var entry in snapshot)
                {
                    _ = entry.Name;
                }
                _ = collector.ToolCallCount;
                _ = collector.Iterations;
                _ = collector.GetFinalOutput();
            }
        });

        await Task.WhenAll(tasks);
        Volatile.Write(ref stopReading, 1);
        await reader;

        AssertEqual(writers * perWriter, collector.ToolCallCount, "工具调用计数与真实一致");
        AssertEqual(writers * perWriter, collector.ToolCallSummaries.Count, "摘要条数与真实一致");
        AssertEqual(
            writers * perWriter,
            collector.ToolCallSummaries.Select(t => t.Id).Distinct().Count(),
            "摘要 Id 无重复 / 无撕裂");
        Assert(Volatile.Read(ref progressCallbacks) > 0, "进度回调确实被触发过（否则这条回归是空转）");
        Assert(collector.GetFinalOutput().Contains("delta", StringComparison.Ordinal), "并发下文本累积不丢");
    }

    /// <summary>
    /// 快照语义：读者拿到的必须是**副本**。若哪天有人把 `ToolCallSummaries` 改回
    /// `=> _toolCallSummaries`，这条会立刻红 —— 而并发压测未必每次都能撞上。
    /// </summary>
    private static async Task RunSnapshotImmutabilitySuiteAsync()
    {
        var collector = new SubAgentRunCollector();
        await collector.ObserveAsync(ToolCallStart("a"));

        var snapshot = collector.ToolCallSummaries;
        AssertEqual(1, snapshot.Count, "快照条数 = 取快照时的真实条数");

        await collector.ObserveAsync(ToolCallStart("b"));
        await collector.ObserveAsync(ToolCallResult("a"));

        AssertEqual(1, snapshot.Count, "旧快照不被后续写入改动（交的是副本，不是活列表）");
        AssertEqual("running", snapshot[0].Status, "旧快照里的状态也不被原地改写");
        AssertEqual(2, collector.ToolCallSummaries.Count, "新读拿到的是最新快照");
        AssertEqual(
            "completed",
            collector.ToolCallSummaries.First(t => t.Id == "a").Status,
            "新快照看得到状态更新");
    }

    private static AgentRuntimeStreamEvent ToolCallStart(string id) =>
        new("tool_call_start", ToolCall: new AgentRuntimeToolCallState(id, "noop", EmptyInput(), "running"));

    private static AgentRuntimeStreamEvent ToolCallResult(string id) =>
        new("tool_call_result", ToolCall: new AgentRuntimeToolCallState(id, "noop", EmptyInput(), "completed"));

    private static AgentRuntimeStreamEvent TextDelta(string text) => new("text_delta", Text: text);

    private static JsonElement EmptyInput() => JsonDocument.Parse("{}").RootElement.Clone();

    private static void Assert(bool condition, string label)
    {
        _checks++;
        if (!condition)
        {
            throw new InvalidOperationException($"断言失败：{label}");
        }
    }

    private static void AssertEqual<T>(T expected, T actual, string label)
    {
        _checks++;
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
        {
            throw new InvalidOperationException($"断言失败：{label}（期望 {expected}，实际 {actual}）");
        }
    }
}
