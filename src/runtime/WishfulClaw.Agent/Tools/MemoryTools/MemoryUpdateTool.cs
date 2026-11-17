using System.Text.Json;

using WishfulClaw.Core.Tools;

using WishfulClaw.Core.Protocol;

using Microsoft.Data.Sqlite;
using WishfulClaw.Infrastructure.Db;



using WishfulClaw.Agent;

namespace WishfulClaw.Agent.Tools.MemoryTools;



using static WishfulClaw.Agent.Tools.ToolHelpers;



/// <summary>

/// Update a memory entry in SQLite by id. Can update content, priority, or mark as deprecated.

/// </summary>

public sealed class MemoryUpdateTool : IToolExecutor

{

    public string Name => "memory_update";



    public string Description =>

        "Update a memory entry in the database by its id. " +

        "Can update content, priority, or mark as deprecated (status='deprecated'). " +

        "Use this to correct or deprecate memories that are wrong or outdated.";



    public string[]? VisibleScopes => ToolVisibilityScopes.GlobalSideAndWorkRuns;

    public bool IsCore => true;

    public JsonElement InputSchema { get; } = ParseSchema(

        """{"type":"object","properties":{"id":{"type":"integer","description":"The memory entry id (from memory_search results)"},"content":{"type":"string","description":"New content for the memory entry. Omit to keep existing content."},"priority":{"type":"string","enum":["permanent","lasting","standard","ephemeral"],"description":"New priority level. Omit to keep existing."},"status":{"type":"string","enum":["active","deprecated"],"description":"New status. Use 'deprecated' to mark as outdated/wrong. Omit to keep existing."}},"required":["id"]}""");



    public Task<ToolResult> ExecuteAsync(JsonElement input, ToolExecutionContext context)

    {

        try

        {

            // T-353：schema 给 priority / status 都写了 enum，实现原来一个都不查，照抄进库。
            // 写进 status='archived' 之后：默认搜索的过滤条件是 status IN ('active','warm')
            // （MemoryFtsService:53），召回里 hit.Status=="active"?1.0:WarmScoreWeight
            // （MemoryRecallService:203）—— 条目从此搜不到、还被降权，而回执说 updated successfully。
            // content: "" 同理：判据是 content is not null，空串判真，直接把条目内容清空。
            // 校验特意排在 id 检查与 DbClient.GetClient() 之前：非法参数不该先碰库。
            var validatedPriority = GetString(input, "priority");
            if (validatedPriority is not null)
            {
                var canonical = CanonicalPriority(validatedPriority);
                if (canonical is null)
                {
                    return Task.FromResult(new ToolResult(
                        $"memory_update: 'priority' must be one of permanent, lasting, standard, ephemeral " +
                        $"(got \"{validatedPriority}\"). Omit it to keep the existing priority.", true));
                }

                // 顺便统一拼写：原来 "P1" 会原样写成 "p1"，内存表里于是同时存着
                // "lasting"（memory_append 写）与 "p1"（memory_update 写）两种写法。
                validatedPriority = canonical;
            }

            var validatedStatus = GetString(input, "status")?.Trim().ToLowerInvariant();
            if (validatedStatus is not null && validatedStatus is not "active" and not "deprecated")
            {
                return Task.FromResult(new ToolResult(
                    $"memory_update: 'status' must be 'active' or 'deprecated' (got \"{validatedStatus}\"). " +
                    "Omit it to keep the existing status.", true));
            }

            var validatedContent = GetString(input, "content");
            if (validatedContent is not null && string.IsNullOrWhiteSpace(validatedContent))
            {
                return Task.FromResult(new ToolResult(
                    "memory_update: 'content' cannot be empty. Omit it to keep the existing content, " +
                    "or pass the new text.", true));
            }

            var id = GetLong(input, "id");

            if (id <= 0)

                return Task.FromResult(new ToolResult("memory_update requires a positive 'id' parameter", true));



            var db = DbClient.GetClient();

            var entry = db.QueryFirstOrDefault(
                "SELECT * FROM memory_entries WHERE id = @id",
                EntityMappers.MapMemoryEntry, new SqliteParameter("@id", id));

            if (entry is null)

                return Task.FromResult(new ToolResult($"Memory entry with id={id} not found.", true));



            var changed = false;

            var content = validatedContent;

            if (content is not null)

            {

                entry.Content = content;

                changed = true;

            }



            var priority = validatedPriority;

            if (priority is not null)

            {

                entry.Priority = priority;

                changed = true;

            }



            var status = validatedStatus;

            if (status is not null)

            {

                entry.Status = status;

                changed = true;

            }



            if (!changed)

                return Task.FromResult(new ToolResult("No fields to update. Provide content, priority, or status.", true));



            entry.UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();

            // Use WhereColumns to update by primary key, only SET changed columns

            db.Execute(
                "UPDATE memory_entries SET title = @title, content = @content, priority = @priority, " +
                "status = @status, updated_at = @ua WHERE id = @id",
                new SqliteParameter("@title", (object?)entry.Title ?? DBNull.Value),
                new SqliteParameter("@content", entry.Content),
                new SqliteParameter("@priority", entry.Priority),
                new SqliteParameter("@status", entry.Status),
                new SqliteParameter("@ua", entry.UpdatedAt),
                new SqliteParameter("@id", id));



            MemoryUpdateQueue.Enqueue(context.SessionId ?? "",
                $"Memory entry #{id} updated (fields changed: {(content is not null ? "content " : "")}{(priority is not null ? "priority " : "")}{(status is not null ? "status" : "")}).");

            return Task.FromResult(new ToolResult($"Memory entry #{id} updated successfully."));

        }

        catch (Exception ex)

        {

            WorkerLog.Error($"MemoryUpdateTool failed: {ex.GetType().Name}: {ex.Message} | StackTrace: {ex.StackTrace}");

            return Task.FromResult(new ToolResult($"Memory update failed: {ex.Message}", true));

        }

    }

    /// <summary>
    /// T-353：把 priority 归一成库里唯一的规范拼写，不认识就返回 null（由调用方硬拒）。
    /// 接受的名字与 <see cref="MemoryToolHelpers.NormalizePriority"/>（memory_append 用的那套）
    /// 保持一致：四个名字加 p0~p3 代号，免得两个工具认两个集合。
    /// </summary>
    private static string? CanonicalPriority(string value) => value.Trim().ToLowerInvariant() switch
    {
        "permanent" or "p0" => "permanent",
        "lasting" or "p1" => "lasting",
        "standard" or "p2" => "standard",
        "ephemeral" or "p3" => "ephemeral",
        _ => null,
    };

}

