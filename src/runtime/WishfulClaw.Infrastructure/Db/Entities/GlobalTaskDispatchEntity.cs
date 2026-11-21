using System.Text.Json.Serialization;

namespace WishfulClaw.Infrastructure.Db;

// ─── Global Task Dispatch Entity (global task → project session assignments) ───
// Dispatch records are permanent: they are never cascade-deleted with tasks or
// sessions, and they must NOT reference the session-scoped tasks table.

public static class GlobalTaskDispatchKindValues
{
    /// <summary>Plain communication: question, reminder, follow-up.</summary>
    public const string Message = "message";

    /// <summary>Trackable work assignment bound to a global task.</summary>
    public const string WorkRequest = "work_request";
}

public static class GlobalTaskDispatchStatusValues
{
    public const string Pending = "pending";
    public const string Sent = "sent";
    public const string Acknowledged = "acknowledged";
    public const string InProgress = "in_progress";
    public const string Completed = "completed";

    /// <summary>
    /// S-280（v3-iter-5）：目标会话跑完了但**没有**显式回执，由我们归档层代标。
    /// 与 <see cref="Completed"/> 必须区分开 —— 卡片上要写明「未显式回复」，
    /// 不许把隐式完成伪装成显式完成。
    /// </summary>
    public const string CompletedImplicit = "completed_implicit";

    public const string Blocked = "blocked";
    public const string Failed = "failed";
    public const string Cancelled = "cancelled";
}

public class GlobalTaskDispatchEntity
{
    public string Id { get; set; } = string.Empty;

    public string GlobalTaskId { get; set; } = string.Empty;

    public string? ProjectId { get; set; }

    public string SessionId { get; set; } = string.Empty;

    /// <summary>The global agent session that created this dispatch (reply routing target).</summary>
    public string? SourceSessionId { get; set; }

    public string Kind { get; set; } = GlobalTaskDispatchKindValues.Message;

    public string Instruction { get; set; } = string.Empty;

    public string Status { get; set; } = GlobalTaskDispatchStatusValues.Pending;

    /// <summary>Latest explicit reply / result summary from the target session agent.</summary>
    public string? LatestReport { get; set; }

    /// <summary>Failure reason when delivery fails (target missing/deleted etc.).</summary>
    public string? Error { get; set; }

    /// <summary>
    /// T-454 刀 2：这件活产出了什么 —— JSON 数组文本，元素形如
    /// <c>{"kind":"commit","value":"abc1234"}</c>。NULL = 没回报过产出物（老行如此）。
    /// 存文本而不是结构化类型，是为了与 <c>global_tasks.tags</c> 同一种存法：
    /// 这一列永远由回报方追加，我们不做语义解释，解析交给读的人。
    /// </summary>
    public string? Artifacts { get; set; }

    public long CreatedAt { get; set; }

    public long UpdatedAt { get; set; }

    public long? CompletedAt { get; set; }
}

// ─── Global Task Dispatch DTO (snake_case wire format) ───

public sealed class GlobalTaskDispatchRow
{
    public string Id { get; set; } = string.Empty;

    [JsonPropertyName("global_task_id")]
    public string GlobalTaskId { get; set; } = string.Empty;

    [JsonPropertyName("project_id")]
    public string? ProjectId { get; set; }

    [JsonPropertyName("session_id")]
    public string SessionId { get; set; } = string.Empty;

    [JsonPropertyName("source_session_id")]
    public string? SourceSessionId { get; set; }

    public string Kind { get; set; } = GlobalTaskDispatchKindValues.Message;

    public string Instruction { get; set; } = string.Empty;

    public string Status { get; set; } = GlobalTaskDispatchStatusValues.Pending;

    [JsonPropertyName("latest_report")]
    public string? LatestReport { get; set; }

    public string? Error { get; set; }

    /// <summary>产出物：JSON 数组文本，NULL = 没回报过（T-454 刀 2）。</summary>
    public string? Artifacts { get; set; }

    [JsonPropertyName("created_at")]
    public long CreatedAt { get; set; }

    [JsonPropertyName("updated_at")]
    public long UpdatedAt { get; set; }

    [JsonPropertyName("completed_at")]
    public long? CompletedAt { get; set; }

    public static GlobalTaskDispatchRow FromEntity(GlobalTaskDispatchEntity e) => new()
    {
        Id = e.Id,
        GlobalTaskId = e.GlobalTaskId,
        ProjectId = e.ProjectId,
        SessionId = e.SessionId,
        SourceSessionId = e.SourceSessionId,
        Kind = e.Kind,
        Instruction = e.Instruction,
        Status = e.Status,
        LatestReport = e.LatestReport,
        Error = e.Error,
        Artifacts = e.Artifacts,
        CreatedAt = e.CreatedAt,
        UpdatedAt = e.UpdatedAt,
        CompletedAt = e.CompletedAt
    };
}

// ─── Global Task Dispatch Result Records ───

public sealed record GlobalTaskDispatchFindResult(bool Success, GlobalTaskDispatchRow? Dispatch, string? Error);
public sealed record GlobalTaskDispatchListResult(bool Success, List<GlobalTaskDispatchRow> Dispatches, string? Error);

/// <summary>
/// 一页 dispatch 记录 + 总数（T-454 刀 1）。
///
/// 只在调用方**传了 `limit`** 时返回这个形状；不传时仍回裸数组 —— 渲染层任务板和既有
/// 测试都按数组读，不能为了分页把它们的读法一起改掉。`Total` 是同一组过滤条件下的总条数，
/// 调用方拿它算还有多少页，不必再猜“是不是被截断了”。
/// </summary>
public sealed record GlobalTaskDispatchPageResult(
    bool Success,
    List<GlobalTaskDispatchRow> Dispatches,
    long Total,
    int Limit,
    int Offset,
    string? Error);
public sealed record GlobalTaskDispatchMutationResult(bool Success, int Changed, string? Error);
