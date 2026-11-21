using System.Text.Json.Serialization;

namespace WishfulClaw.Infrastructure.Db;

// ─── T-454 刀 3：项目状态聚合视图（只读） ───
// 要回答的问题只有一个：「这个项目现在到哪一步了」。按项目聚合，不按任务 ——
// 任务有几单不是人关心的，进度到哪才是。字段集在需求单 §四 已定死，不许临时换。

public sealed class ProjectStatusRow
{
    [JsonPropertyName("project_id")]
    public string ProjectId { get; set; } = string.Empty;

    /// <summary>
    /// 当前阶段 = 该项目在跑的那件活所属的全局任务标题；没有在跑的，退到最近完成的那件。
    /// 一件都没有（项目下零派单）时为 null —— 不编一个「未开始」出来，那是猜测不是事实。
    /// </summary>
    public string? Stage { get; set; }

    public ProjectProgressRow Progress { get; set; } = new();

    /// <summary>最近一笔可识别的 commit 产出物；没有回报过 commit 时为 null。</summary>
    [JsonPropertyName("last_commit")]
    public ProjectLastCommitRow? LastCommit { get; set; }

    /// <summary>在跑的单（pending / sent / acknowledged / in_progress），按最近更新倒序。</summary>
    [JsonPropertyName("active_dispatches")]
    public List<ProjectActiveDispatchRow> ActiveDispatches { get; set; } = [];

    /// <summary>该项目任何派单最近一次变动的时间（unix 毫秒）；零派单时为 null。</summary>
    [JsonPropertyName("updated_at")]
    public long? UpdatedAt { get; set; }
}

/// <summary>
/// 进度计数。`done` 只认两种真完成：显式完成与「跑完了没回执」的隐式完成。
/// 取消不算做完，失败/阻塞更不算 —— 宁可让进度条停着，也不能把没干成的活记成干成了。
/// </summary>
public sealed class ProjectProgressRow
{
    public int Done { get; set; }

    public int Total { get; set; }
}

public sealed class ProjectLastCommitRow
{
    [JsonPropertyName("dispatch_id")]
    public string DispatchId { get; set; } = string.Empty;

    public string Value { get; set; } = string.Empty;

    [JsonPropertyName("updated_at")]
    public long UpdatedAt { get; set; }
}

public sealed class ProjectActiveDispatchRow
{
    [JsonPropertyName("dispatch_id")]
    public string DispatchId { get; set; } = string.Empty;

    [JsonPropertyName("session_id")]
    public string SessionId { get; set; } = string.Empty;

    /// <summary>派活指令的摘要（截断），够认出「这单是干什么的」即可。</summary>
    public string Instruction { get; set; } = string.Empty;

    public string Status { get; set; } = GlobalTaskDispatchStatusValues.Pending;

    [JsonPropertyName("updated_at")]
    public long UpdatedAt { get; set; }
}

public sealed record ProjectStatusResult(bool Success, ProjectStatusRow? Status, string? Error);
