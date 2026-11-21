using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Infrastructure.Db;

/// <summary>
/// T-454 刀 3：项目状态聚合（只读）。
///
/// 这个端点的存在理由是「调度侧不该靠印象拼进度」—— 2026-11-01 已经实际误报过一次：
/// 把 10-18 的旧口径「14 页待验收」当成当日现状汇报。所以这里只做**读现有事实**的聚合：
/// 派单状态机计数、最近产出物里的 commit、在跑的单，一个字段都不猜。
///
/// 投影用 snake_case，与库里其它 Row/DTO 一致；需求单 §四 里写的是逻辑字段名，
/// 字段集完全对应：projectId → project_id、lastCommit → last_commit、activeDispatches → active_dispatches。
/// </summary>
public static class DbProjectStatusTools
{
    /// <summary>在跑的单最多回这么多条 —— 这是给人看「现在挂着几件活」，不是翻页清单。</summary>
    private const int ActiveDispatchLimit = 20;

    /// <summary>最近多少条带产出物的记录参与「最后一笔 commit」的挑选。</summary>
    private const int ArtifactScanLimit = 20;

    /// <summary>派活指令摘要的长度上限（字符）。</summary>
    private const int InstructionPreviewLength = 120;

    public static WorkerResponse Get(JsonElement parameters)
    {
        try
        {
            var projectId = GetString(parameters, "projectId")?.Trim();
            if (string.IsNullOrEmpty(projectId))
                return Error("projectId is required");

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            var counts = db.QueryFirstOrDefault(
                "SELECT COUNT(*) AS total, " +
                "COALESCE(SUM(CASE WHEN status IN (@completed, @implicit) THEN 1 ELSE 0 END), 0) AS done, " +
                "MAX(updated_at) AS updated_at " +
                "FROM global_task_dispatches WHERE project_id = @pid",
                r => new ProjectStatusCounts(
                    r.GetInt32("total"),
                    r.GetInt32("done"),
                    r.GetNullableInt64("updated_at")),
                new Microsoft.Data.Sqlite.SqliteParameter("@pid", projectId),
                new Microsoft.Data.Sqlite.SqliteParameter("@completed", GlobalTaskDispatchStatusValues.Completed),
                new Microsoft.Data.Sqlite.SqliteParameter("@implicit", GlobalTaskDispatchStatusValues.CompletedImplicit));

            var row = new ProjectStatusRow
            {
                ProjectId = projectId,
                Stage = FindStage(db, projectId),
                Progress = new ProjectProgressRow
                {
                    Done = counts?.Done ?? 0,
                    Total = counts?.Total ?? 0
                },
                LastCommit = FindLastCommit(db, projectId),
                ActiveDispatches = LoadActiveDispatches(db, projectId),
                UpdatedAt = counts?.UpdatedAt
            };

            return WorkerResponse.Json(new ProjectStatusResult(true, row, null), InfrastructureJsonContext.Default.ProjectStatusResult);
        }
        catch (Exception ex)
        {
            WorkerLog.Error($"DbProjectStatusTools.Get failed: {ex.Message}");
            return WorkerResponse.Error(ex.Message);
        }
    }

    /// <summary>
    /// 当前阶段：先看有没有在跑的活，有就取那件活所属任务的标题；没有则退到最近完成的那件。
    /// 都没有（项目下零派单）返回 null —— 不编「未开始」。
    /// </summary>
    private static string? FindStage(DbService db, string projectId)
    {
        return db.QueryFirstOrDefault(
            "SELECT t.title AS title " +
            "FROM global_task_dispatches d JOIN global_tasks t ON t.id = d.global_task_id " +
            "WHERE d.project_id = @pid " +
            "ORDER BY CASE WHEN d.status IN (@pending, @sent, @acknowledged, @in_progress) THEN 0 ELSE 1 END, " +
            "d.updated_at DESC LIMIT 1",
            r => r.GetString("title"),
            new Microsoft.Data.Sqlite.SqliteParameter("@pid", projectId),
            new Microsoft.Data.Sqlite.SqliteParameter("@pending", GlobalTaskDispatchStatusValues.Pending),
            new Microsoft.Data.Sqlite.SqliteParameter("@sent", GlobalTaskDispatchStatusValues.Sent),
            new Microsoft.Data.Sqlite.SqliteParameter("@acknowledged", GlobalTaskDispatchStatusValues.Acknowledged),
            new Microsoft.Data.Sqlite.SqliteParameter("@in_progress", GlobalTaskDispatchStatusValues.InProgress));
    }

    /// <summary>
    /// 最后一笔 commit：扫最近有产出物的记录，取第一条 kind=commit。
    ///
    /// 为什么从 artifacts 里找而不是问 git：DB 层不知道项目工作目录在哪，也不该去跑 git。
    /// 产出物是目标会话自己回报的，它说提交了什么就是什么 —— 我们只负责如实转述。
    /// </summary>
    private static ProjectLastCommitRow? FindLastCommit(DbService db, string projectId)
    {
        var candidates = db.Query(
            "SELECT id, artifacts, updated_at FROM global_task_dispatches " +
            "WHERE project_id = @pid AND artifacts IS NOT NULL " +
            "ORDER BY updated_at DESC LIMIT @limit",
            r => new ProjectStatusArtifactCandidate(
                r.GetString("id"),
                r.GetNullableString("artifacts"),
                r.GetInt64("updated_at")),
            new Microsoft.Data.Sqlite.SqliteParameter("@pid", projectId),
            new Microsoft.Data.Sqlite.SqliteParameter("@limit", ArtifactScanLimit));

        foreach (var candidate in candidates)
        {
            if (string.IsNullOrWhiteSpace(candidate.Artifacts))
                continue;

            string? commit = null;
            try
            {
                using var document = JsonDocument.Parse(candidate.Artifacts);
                if (document.RootElement.ValueKind != JsonValueKind.Array)
                    continue;

                foreach (var item in document.RootElement.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object)
                        continue;
                    if (!item.TryGetProperty("kind", out var kind) || kind.ValueKind != JsonValueKind.String)
                        continue;
                    if (!string.Equals(kind.GetString(), "commit", StringComparison.OrdinalIgnoreCase))
                        continue;
                    if (!item.TryGetProperty("value", out var value) || value.ValueKind != JsonValueKind.String)
                        continue;
                    commit = value.GetString();
                    break;
                }
            }
            catch (JsonException)
            {
                // 脏数据（历史上从别的入口写进来的）跳过即可，不该让整次查询失败。
                continue;
            }

            if (!string.IsNullOrWhiteSpace(commit))
            {
                return new ProjectLastCommitRow
                {
                    DispatchId = candidate.DispatchId,
                    Value = commit,
                    UpdatedAt = candidate.UpdatedAt
                };
            }
        }

        return null;
    }

    private static List<ProjectActiveDispatchRow> LoadActiveDispatches(DbService db, string projectId)
    {
        return db.Query(
            "SELECT id, session_id, instruction, status, updated_at FROM global_task_dispatches " +
            "WHERE project_id = @pid AND status IN (@pending, @sent, @acknowledged, @in_progress) " +
            "ORDER BY updated_at DESC LIMIT @limit",
            r => new ProjectActiveDispatchRow
            {
                DispatchId = r.GetString("id"),
                SessionId = r.GetString("session_id"),
                Instruction = Preview(r.GetString("instruction")),
                Status = r.GetString("status"),
                UpdatedAt = r.GetInt64("updated_at")
            },
            new Microsoft.Data.Sqlite.SqliteParameter("@pid", projectId),
            new Microsoft.Data.Sqlite.SqliteParameter("@limit", ActiveDispatchLimit),
            new Microsoft.Data.Sqlite.SqliteParameter("@pending", GlobalTaskDispatchStatusValues.Pending),
            new Microsoft.Data.Sqlite.SqliteParameter("@sent", GlobalTaskDispatchStatusValues.Sent),
            new Microsoft.Data.Sqlite.SqliteParameter("@acknowledged", GlobalTaskDispatchStatusValues.Acknowledged),
            new Microsoft.Data.Sqlite.SqliteParameter("@in_progress", GlobalTaskDispatchStatusValues.InProgress));
    }

    /// <summary>压成一行短摘要：换行变空格，超长截断并留省略号。</summary>
    private static string Preview(string instruction)
    {
        var flattened = instruction.Replace('\r', ' ').Replace('\n', ' ').Trim();
        return flattened.Length <= InstructionPreviewLength
            ? flattened
            : flattened[..InstructionPreviewLength] + "…";
    }

    private static WorkerResponse Error(string message)
        => WorkerResponse.Json(new ProjectStatusResult(false, null, message), InfrastructureJsonContext.Default.ProjectStatusResult);

    private static string? GetString(JsonElement parameters, string name)
    {
        return parameters.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString()
            : null;
    }

    private sealed record ProjectStatusCounts(int Total, int Done, long? UpdatedAt);

    private sealed record ProjectStatusArtifactCandidate(string DispatchId, string? Artifacts, long UpdatedAt);
}
