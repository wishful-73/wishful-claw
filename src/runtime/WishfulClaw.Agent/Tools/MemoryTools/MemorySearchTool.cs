using System.Text.Json;

using System.Text;

using WishfulClaw.Core.Tools;

using WishfulClaw.Workspace.Memory;



namespace WishfulClaw.Agent.Tools.MemoryTools;



using static WishfulClaw.Agent.Tools.ToolHelpers;



/// <summary>

/// Search memory entries in SQLite. FTS5 trigram first, LIKE fallback.

/// </summary>

public sealed class MemorySearchTool : IToolExecutor

{

    /// <summary>schema 里声明的 <c>maximum:50</c>，同时也是 <c>MemoryFtsService</c> 的 clamp 上限。</summary>
    private const int MaxLimit = 50;

    private readonly IMemorySearch _search;



    public MemorySearchTool(IMemorySearch search) => _search = search;



    public string Name => "memory_search";



    public string Description =>

        "Search memory entries in the database by keyword. " +

        "Uses fast FTS index first; falls back to LIKE scan if no results. " +

        "Results include entry id — use memory_update to modify entries.";



    public string[]? VisibleScopes => ToolVisibilityScopes.Everywhere;

    public bool IsCore => true;

    public JsonElement InputSchema { get; } = ParseSchema(

        """{"type":"object","properties":{"query":{"type":"string","description":"Search query"},"include_deprecated":{"type":"boolean","default":false,"description":"Include deprecated entries in results"},"limit":{"type":"integer","default":10,"minimum":1,"maximum":50}},"required":["query"]}""");



    public async Task<ToolResult> ExecuteAsync(JsonElement input, ToolExecutionContext context)

    {

        var query = GetString(input, "query");

        if (string.IsNullOrWhiteSpace(query))

            return new ToolResult("memory_search requires a non-empty 'query' parameter", true);



        // T-353：schema 写了 minimum:1 / maximum:50，实现原来一个都不查。
        // limit<=0 会在 MemoryFtsService:38 直接返回空列表，于是工具回「No matching」——
        // 跟「真的没搜到」同一句话，调用方永远分不清。超 50 则被 clamp，一句不说。
        var limit = GetInt(input, "limit", 10);
        if (limit <= 0)
        {
            return new ToolResult(
                $"memory_search: 'limit' must be at least 1 (got {limit}). " +
                "Omit it to use the default 10, or pass a value between 1 and 50.", true);
        }

        var limitClamped = limit > MaxLimit;
        if (limitClamped) limit = MaxLimit;

        var scope = MemoryToolHelpers.ResolveScope(context);

        var includeDeprecated = GetBool(input, "include_deprecated", false);



        var hits = await _search.SearchAsync(query!, scope, limit, includeDeprecated, ct: context.CancellationToken);



        if (hits.Count == 0)

            return new ToolResult("No matching memory entries found.");



        var sb = new StringBuilder();

        if (limitClamped)
        {
            sb.AppendLine($"(limit clamped to {MaxLimit}; you asked for more)");
            sb.AppendLine();
        }

        sb.AppendLine($"Matches: {hits.Count}");

        foreach (var hit in hits)

        {

            sb.AppendLine($"\n[id={hit.Id}] {hit.Title} (priority={hit.Priority}, scope={hit.Scope})");

            var content = hit.Content;

            if (content.Length > 400)

                content = content[..400] + "\u2026";

            sb.AppendLine("  " + content.Replace("\n", "\n  ", StringComparison.Ordinal));

        }

        return new ToolResult(sb.ToString().TrimEnd());

    }



}

