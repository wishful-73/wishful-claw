using System.Text.Json;
using WishfulClaw.Agent.Tools.MemoryTools;
using WishfulClaw.Core.Tools;
using WishfulClaw.Workspace.Memory;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-353 回归：记忆工具的参数边界静默。
///
/// 两处，与 T-350（Grep/Glob）、T-351（LS）同族 —— schema 把规矩写得很清楚，实现一处都不查：
///
/// ① <c>memory_search</c> 的 schema 声明 <c>limit</c> 为 <c>minimum:1, maximum:50</c>，
///    <c>GetInt</c> 原样往下传。<c>MemoryFtsService</c> 第 38 行 <c>limit &lt;= 0</c> 直接
///    返回空列表，于是 limit=0 时工具回「No matching memory entries found.」 —— 一模一样
///    的文案也用于「真的没搜到」，调用方永远分不清。limit 超 50 则被 clamp，一句不说。
///
/// ② <c>memory_update</c> 的 schema 给 <c>priority</c> / <c>status</c> 都写了 enum，
///    实现里 <c>entry.Status = status.ToLowerInvariant()</c> 照抄进库。写进
///    <c>status='archived'</c> 之后：默认搜索的过滤条件是 <c>status IN ('active','warm')</c>
///    （MemoryFtsService:53），召回里 <c>hit.Status == "active" ? 1.0 : WarmScoreWeight</c>
///    （MemoryRecallService:203）—— 条目从此搜不到、还被降权，而工具回的是
///    「updated successfully」。<c>content: ""</c> 同理：判据是 <c>content is not null</c>，
///    空串判真，直接把条目内容清空。
///
/// 判据 5~7 用 <c>id: 0</c> 反向确认「合法值确实通过了校验」：校验排在 id 检查之前、
/// 更排在 <c>DbClient.GetClient()</c> 之前，所以整组测试一次都不碰真库。
/// </summary>
internal static partial class Program
{
    private sealed class RecordingSearch : IMemorySearch
    {
        public int LastLimit { get; private set; } = int.MinValue;
        public int Calls { get; private set; }

        public Task<IReadOnlyList<MemorySearchResult>> SearchAsync(
            string query, string? scope = null, int limit = 10, bool includeDeprecated = false,
            long? from = null, long? to = null, CancellationToken ct = default)
        {
            Calls++;
            LastLimit = limit;
            IReadOnlyList<MemorySearchResult> hits =
            [
                new MemorySearchResult
                {
                    Id = 7,
                    Title = "probe",
                    Content = "probe body",
                    Scope = scope ?? "global",
                    Priority = "standard",
                    Status = "active",
                }
            ];
            return Task.FromResult(hits);
        }
    }

    private static async Task<(ToolResult Result, RecordingSearch Search)> RunMemorySearch(
        Dictionary<string, object> payload)
    {
        var search = new RecordingSearch();
        var tool = new MemorySearchTool(search);
        var result = await tool.ExecuteAsync(ToJson(payload), new ToolExecutionContext(SessionId: "t353"));
        return (result, search);
    }

    private static Task<ToolResult> RunMemoryUpdate(Dictionary<string, object> payload)
        => new MemoryUpdateTool().ExecuteAsync(ToJson(payload), new ToolExecutionContext(SessionId: "t353"));

    private static void RunMemoryArgsSuite(string root)
    {
        _ = root;

        // ── ① memory_search 的 limit ──────────────────────────────────────
        var zero = RunMemorySearch(new() { ["query"] = "probe", ["limit"] = 0 }).GetAwaiter().GetResult();
        Check(zero.Result.IsError && !zero.Result.Content.Contains("No matching"),
            $"#t353-1 limit=0 必须报错，不许回「No matching」（实得：{Truncate(zero.Result.Content)}）");
        Check(zero.Search.Calls == 0,
            $"#t353-1b limit=0 不许把 0 递给搜索层（实得调用 {zero.Search.Calls} 次）");

        var negative = RunMemorySearch(new() { ["query"] = "probe", ["limit"] = -3 }).GetAwaiter().GetResult();
        Check(negative.Result.IsError,
            $"#t353-2 limit=-3 必须报错（实得：{Truncate(negative.Result.Content)}）");

        var huge = RunMemorySearch(new() { ["query"] = "probe", ["limit"] = 500 }).GetAwaiter().GetResult();
        Check(!huge.Result.IsError, $"#t353-3 limit=500 不报错（实得：{Truncate(huge.Result.Content)}）");
        Check(huge.Search.LastLimit == 50,
            $"#t353-3b limit 超 50 要按 50 查（实得递下去 {huge.Search.LastLimit}）");
        Check(huge.Result.Content.Contains("50"),
            $"#t353-3c limit 被压到 50 必须说出来（实得：{Truncate(huge.Result.Content)}）");

        var normal = RunMemorySearch(new() { ["query"] = "probe", ["limit"] = 5 }).GetAwaiter().GetResult();
        Check(normal.Search.LastLimit == 5 && !normal.Result.Content.Contains("clamped"),
            $"#t353-4 正常 limit 不受影响、不许加噪音（实得递下去 {normal.Search.LastLimit}）");

        // ── ② memory_update 的 enum ──────────────────────────────────────
        var badStatus = RunMemoryUpdate(new() { ["id"] = 1, ["status"] = "archived" }).GetAwaiter().GetResult();
        Check(badStatus.IsError && badStatus.Content.Contains("deprecated"),
            $"#t353-5 status 只认 active/deprecated，其它必须硬拒（实得：{Truncate(badStatus.Content)}）");

        var badPriority = RunMemoryUpdate(new() { ["id"] = 1, ["priority"] = "urgent" }).GetAwaiter().GetResult();
        Check(badPriority.IsError && badPriority.Content.Contains("standard"),
            $"#t353-6 priority 只认四个枚举，其它必须硬拒（实得：{Truncate(badPriority.Content)}）");

        var emptyContent = RunMemoryUpdate(new() { ["id"] = 1, ["content"] = "" }).GetAwaiter().GetResult();
        Check(emptyContent.IsError,
            $"#t353-7 content 空串不许清空条目（实得：{Truncate(emptyContent.Content)}）");

        // ── ③ 反向：合法值必须真的过校验（id=0 让它在下一关被拦，不进库） ──
        var okStatus = RunMemoryUpdate(new() { ["id"] = 0, ["status"] = "deprecated" }).GetAwaiter().GetResult();
        Check(okStatus.Content.Contains("positive") && !okStatus.Content.Contains("status"),
            $"#t353-8 status='deprecated' 必须过校验（实得：{Truncate(okStatus.Content)}）");

        var okPriority = RunMemoryUpdate(new() { ["id"] = 0, ["priority"] = "permanent" }).GetAwaiter().GetResult();
        Check(okPriority.Content.Contains("positive") && !okPriority.Content.Contains("priority"),
            $"#t353-9 priority='permanent' 必须过校验（实得：{Truncate(okPriority.Content)}）");
    }
}
