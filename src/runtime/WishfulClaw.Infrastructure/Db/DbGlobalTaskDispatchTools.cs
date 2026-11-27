using System.Text.Json;
using Microsoft.Data.Sqlite;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Infrastructure.Db;

/// <summary>
/// DB endpoints for global task dispatch records (global_task_dispatches table).
/// Dispatch records are permanent — never cascade-deleted with sessions, and
/// they never reference the session-scoped tasks table.
/// Contract: camelCase input params, snake_case GlobalTaskDispatchRow results.
/// </summary>
public static class DbGlobalTaskDispatchTools
{
    private const string DispatchSelect =
        "SELECT id, global_task_id, project_id, session_id, source_session_id, kind, instruction, status, latest_report, error, " +
        "artifacts, created_at, updated_at, completed_at FROM global_task_dispatches";

    /// <summary>
    /// 一页最多这么多条（T-454 刀 1）。
    ///
    /// 存在意义是防止模型传 `limit: 100000` —— 那等于把「1MB 被截断」原样搬回来，
    /// 只是多了一个看起来在解决问题的参数。夹过的实际值会写在回包的 `limit` 里。
    /// </summary>
    public const int MaxPageSize = 500;

    /// <summary>
    /// 读派发记录（T-454 刀 1：分页）。
    ///
    /// **传了 `limit` 才分页**：返回带 `total` 的 `GlobalTaskDispatchPageResult`；
    /// 不传时保持旧形状直接回裸数组 —— 任务板（`task-board-store.ts` 的 `loadDispatches`）
    /// 与既有回归测试都按数组读，不能为了加个分页把它们的读法一起改掉。
    /// 不传时也不做隐式截断：那是渲染层的本地读取，条数受「单个任务」限制；
    /// 真正会撞 1MB 的是模型侧入口，那一侧由 `AgentRuntimeGlobalTaskExecutor` 默认补 `limit`。
    /// </summary>
    public static WorkerResponse List(JsonElement parameters)
    {
        try
        {
            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            var (where, sqlParams) = BuildFilter(parameters);

            var requestedLimit = GetInt(parameters, "limit");
            if (requestedLimit <= 0)
            {
                var all = db.Query(
                    $"{DispatchSelect}{where} ORDER BY updated_at DESC",
                    r => GlobalTaskDispatchRow.FromEntity(EntityMappers.MapGlobalTaskDispatch(r)),
                    sqlParams.ToArray());
                return WorkerResponse.Json(all, InfrastructureJsonContext.Default.ListGlobalTaskDispatchRow);
            }

            var limit = Math.Min(requestedLimit, MaxPageSize);
            var offset = Math.Max(0, GetInt(parameters, "offset"));
            // 总数用同一组过滤条件单独数一遍：模型靠它判断「还有没有下一页」，
            // 不靠「这一页不满 50 条＝到底了」这种碰到整页边界就错的推断。
            var total = db.QueryScalar<long>(
                $"SELECT COUNT(*) FROM global_task_dispatches{where}",
                sqlParams.ToArray());

            var pageParams = sqlParams.ToList();
            pageParams.Add(new SqliteParameter("@limit", limit));
            pageParams.Add(new SqliteParameter("@offset", offset));
            var rows = db.Query(
                $"{DispatchSelect}{where} ORDER BY updated_at DESC LIMIT @limit OFFSET @offset",
                r => GlobalTaskDispatchRow.FromEntity(EntityMappers.MapGlobalTaskDispatch(r)),
                pageParams.ToArray());
            return WorkerResponse.Json(
                new GlobalTaskDispatchPageResult(true, rows, total, limit, offset, null),
                InfrastructureJsonContext.Default.GlobalTaskDispatchPageResult);
        }
        catch (Exception ex) { WorkerLog.Error($"DbGlobalTaskDispatchTools.List failed: {ex.Message}"); return WorkerResponse.Error(ex.Message); }
    }

    /// <summary>四个可选过滤条件 —— `List` 的 COUNT 与 SELECT 必须用同一份，不然 total 对不上页数。</summary>
    private static (string Where, List<SqliteParameter> Parameters) BuildFilter(JsonElement parameters)
    {
        var where = " WHERE 1=1";
        var sqlParams = new List<SqliteParameter>();
        var globalTaskId = GetString(parameters, "globalTaskId");
        var sessionId = GetString(parameters, "sessionId");
        var projectId = GetString(parameters, "projectId");
        var status = GetString(parameters, "status");
        if (!string.IsNullOrEmpty(globalTaskId))
        {
            where += " AND global_task_id = @gtid";
            sqlParams.Add(new SqliteParameter("@gtid", globalTaskId));
        }
        if (!string.IsNullOrEmpty(sessionId))
        {
            where += " AND session_id = @sid";
            sqlParams.Add(new SqliteParameter("@sid", sessionId));
        }
        if (!string.IsNullOrEmpty(projectId))
        {
            where += " AND project_id = @pid";
            sqlParams.Add(new SqliteParameter("@pid", projectId));
        }
        if (!string.IsNullOrEmpty(status))
        {
            where += " AND status = @status";
            sqlParams.Add(new SqliteParameter("@status", status));
        }
        return (where, sqlParams);
    }

    public static WorkerResponse Get(JsonElement parameters)
    {
        try
        {
            var id = GetString(parameters, "id");
            if (string.IsNullOrEmpty(id))
                return WorkerResponse.Json(new GlobalTaskDispatchFindResult(false, null, "id is required"), InfrastructureJsonContext.Default.GlobalTaskDispatchFindResult);

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);
            var entity = db.QueryFirstOrDefault($"{DispatchSelect} WHERE id = @id", EntityMappers.MapGlobalTaskDispatch,
                new SqliteParameter("@id", id));
            var row = entity != null ? GlobalTaskDispatchRow.FromEntity(entity) : null;
            return WorkerResponse.Json(new GlobalTaskDispatchFindResult(true, row, null), InfrastructureJsonContext.Default.GlobalTaskDispatchFindResult);
        }
        catch (Exception ex) { WorkerLog.Error($"DbGlobalTaskDispatchTools.Get failed: {ex.Message}"); return WorkerResponse.Error(ex.Message); }
    }

    public static WorkerResponse Create(JsonElement parameters)
    {
        try
        {
            var id = GetString(parameters, "id");
            var globalTaskId = GetString(parameters, "globalTaskId");
            var sessionId = GetString(parameters, "sessionId");
            if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(globalTaskId) || string.IsNullOrEmpty(sessionId))
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, "id, globalTaskId and sessionId are required"), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            // 产出物是给调度侧人眼/机器都能读的东西，存进库前先确认它是合法 JSON 数组 ——
            // 宁可当场拒掉，也不要在库里留一段谁也解析不了、还得回头猜的文本。
            var artifacts = GetString(parameters, "artifacts");
            var artifactsError = ValidateArtifacts(artifacts);
            if (artifactsError != null)
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, artifactsError), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            var mutation = db.ExecuteInTransaction((conn, tx) =>
            {
                // Validate the parent task and target session on the same
                // transaction that inserts the dispatch row.
                var taskExists = db.QueryScalar<long>(conn, tx,
                    "SELECT COUNT(*) FROM global_tasks WHERE id = @id",
                    new SqliteParameter("@id", globalTaskId)) > 0;
                if (!taskExists)
                    return new GlobalTaskDispatchMutationResult(false, 0, "Global task not found");

                var targetSessionExists = db.QueryScalar<long>(conn, tx,
                    "SELECT COUNT(*) FROM sessions WHERE id = @id",
                    new SqliteParameter("@id", sessionId)) > 0;
                if (!targetSessionExists)
                    return new GlobalTaskDispatchMutationResult(false, 0, "Target session not found");

                // 判定沿用全项目同一口径（project_id 是否为空），与 getSessionScope() 及
                // DbClient 初始化时的 scope 补写一致；不依赖 scope 列是否已被懒修复（S-189）。
                var sessionExists = db.QueryScalar<long>(conn, tx,
                    "SELECT COUNT(*) FROM sessions WHERE id = @id AND project_id IS NOT NULL",
                    new SqliteParameter("@id", sessionId)) > 0;
                if (!sessionExists)
                    return new GlobalTaskDispatchMutationResult(false, 0, "Target session must be a project session");

                var sessionProjectId = db.QueryFirstOrDefault(
                    conn, tx,
                    "SELECT project_id FROM sessions WHERE id = @id",
                    r => r.GetNullableString("project_id") ?? string.Empty,
                    new SqliteParameter("@id", sessionId));
                if (string.IsNullOrEmpty(sessionProjectId))
                    return new GlobalTaskDispatchMutationResult(false, 0, "Target project session has no projectId");

                var requestedProjectId = GetString(parameters, "projectId");
                if (!string.IsNullOrEmpty(requestedProjectId) && requestedProjectId != sessionProjectId)
                    return new GlobalTaskDispatchMutationResult(false, 0, "projectId does not match the target session's project");

                var kind = GetString(parameters, "kind") ?? GlobalTaskDispatchKindValues.Message;
                if (kind != GlobalTaskDispatchKindValues.Message && kind != GlobalTaskDispatchKindValues.WorkRequest)
                    return new GlobalTaskDispatchMutationResult(false, 0, "kind must be 'message' or 'work_request'");

                var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var changed = db.Execute(conn, tx,
                    "INSERT INTO global_task_dispatches (id, global_task_id, project_id, session_id, source_session_id, kind, instruction, status, " +
                    "latest_report, error, artifacts, created_at, updated_at, completed_at) VALUES " +
                    "(@id, @gtid, @pid, @sid, @srcid, @kind, @instruction, @status, NULL, NULL, @artifacts, @createdAt, @updatedAt, NULL)",
                    new SqliteParameter("@id", id),
                    new SqliteParameter("@gtid", globalTaskId),
                    new SqliteParameter("@pid", sessionProjectId),
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@srcid", (object?)GetString(parameters, "sourceSessionId") ?? DBNull.Value),
                    new SqliteParameter("@kind", kind),
                    new SqliteParameter("@instruction", GetString(parameters, "instruction") ?? ""),
                    new SqliteParameter("@status", GetString(parameters, "status") ?? GlobalTaskDispatchStatusValues.Pending),
                    new SqliteParameter("@artifacts", (object?)artifacts ?? DBNull.Value),
                    new SqliteParameter("@createdAt", GetLong(parameters, "createdAt", now)),
                    new SqliteParameter("@updatedAt", GetLong(parameters, "updatedAt", now)));
                return new GlobalTaskDispatchMutationResult(changed > 0, changed, changed > 0 ? null : "Dispatch was not created");
            });

            if (mutation.Success)
            {
                DbAgentTimelineTools.Log(db, sessionId, null, "task_dispatched",
                    GetString(parameters, "instruction"),
                    DbAgentTimelineTools.Metadata(
                        ("dispatch_id", id),
                        ("global_task_id", globalTaskId),
                        ("kind", GetString(parameters, "kind") ?? GlobalTaskDispatchKindValues.Message)));
            }

            return WorkerResponse.Json(mutation, InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);
        }
        catch (Exception ex) { WorkerLog.Error($"DbGlobalTaskDispatchTools.Create failed: {ex.Message}"); return WorkerResponse.Error(ex.Message); }
    }

    public static WorkerResponse Update(JsonElement parameters)
    {
        try
        {
            var id = GetString(parameters, "id");
            if (string.IsNullOrEmpty(id))
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, "id is required"), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            if (!parameters.TryGetProperty("patch", out var patch) || patch.ValueKind != JsonValueKind.Object)
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, "patch is required"), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            var assignments = new List<string>();
            var sqlParams = new List<SqliteParameter>();
            AddStringPatch(patch, "kind", "kind", assignments, sqlParams);
            AddStringPatch(patch, "instruction", "instruction", assignments, sqlParams);
            AddStringPatch(patch, "status", "status", assignments, sqlParams);
            AddNullableStringPatch(patch, "latestReport", "latest_report", assignments, sqlParams);
            AddNullableStringPatch(patch, "error", "error", assignments, sqlParams);
            // 产出物（T-454 刀 2）：`null` 表示清空，其它值必须是 JSON 数组文本。
            if (patch.TryGetProperty("artifacts", out var artifactsPatch) && artifactsPatch.ValueKind == JsonValueKind.String)
            {
                var artifactsError = ValidateArtifacts(artifactsPatch.GetString());
                if (artifactsError != null)
                    return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, artifactsError), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);
            }
            AddNullableStringPatch(patch, "artifacts", "artifacts", assignments, sqlParams);
            AddNullableLongPatch(patch, "completedAt", "completed_at", assignments, sqlParams);
            if (assignments.Count == 0)
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, "patch has no supported fields"), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            assignments.Add("updated_at = @updatedAt");
            sqlParams.Add(new SqliteParameter("@updatedAt", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            sqlParams.Add(new SqliteParameter("@id", id));
            var changed = db.Execute(
                $"UPDATE global_task_dispatches SET {string.Join(", ", assignments)} WHERE id = @id",
                sqlParams.ToArray());
            if (changed == 0)
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, "Dispatch not found"), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(true, changed, null), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);
        }
        catch (Exception ex) { WorkerLog.Error($"DbGlobalTaskDispatchTools.Update failed: {ex.Message}"); return WorkerResponse.Error(ex.Message); }
    }

    /// <summary>Cancel a dispatch. Completed dispatches cannot be cancelled.</summary>
    public static WorkerResponse Cancel(JsonElement parameters)
    {
        try
        {
            var id = GetString(parameters, "id");
            if (string.IsNullOrEmpty(id))
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, "id is required"), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var changed = db.Execute(
                "UPDATE global_task_dispatches SET status = @status, updated_at = @ua " +
                "WHERE id = @id AND status NOT IN (@completed, @cancelled)",
                new SqliteParameter("@status", GlobalTaskDispatchStatusValues.Cancelled),
                new SqliteParameter("@ua", now),
                new SqliteParameter("@id", id),
                new SqliteParameter("@completed", GlobalTaskDispatchStatusValues.Completed),
                new SqliteParameter("@cancelled", GlobalTaskDispatchStatusValues.Cancelled));
            if (changed == 0)
                return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(false, 0, "Dispatch not found or already completed/cancelled"), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);

            return WorkerResponse.Json(new GlobalTaskDispatchMutationResult(true, changed, null), InfrastructureJsonContext.Default.GlobalTaskDispatchMutationResult);
        }
        catch (Exception ex) { WorkerLog.Error($"DbGlobalTaskDispatchTools.Cancel failed: {ex.Message}"); return WorkerResponse.Error(ex.Message); }
    }

    // ─── Private helpers ───

    /// <summary>
    /// 校验 dispatch 的产出物文本（T-454 刀 2）。返回 null 表示可以写库，
    /// 否则返回给人看的一句话错误。空值（不传 / NULL / 空串）= 没有产出物，放行。
    ///
    /// 为什么收 JSON 数组文本而不是结构体：这一列的内容由目标会话的 agent 自己决定
    /// （commit / 文件路径 / 实核结论都在用），我们不做语义解释，只保证「读的人能 JSON.parse」。
    /// </summary>
    private static string? ValidateArtifacts(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return null;

        try
        {
            using var document = JsonDocument.Parse(raw);
            if (document.RootElement.ValueKind != JsonValueKind.Array)
                return "artifacts must be a JSON array, e.g. [{\"kind\":\"commit\",\"value\":\"abc1234\"}]";
            return null;
        }
        catch (JsonException)
        {
            return "artifacts is not valid JSON";
        }
    }

    private static void AddStringPatch(
        JsonElement patch,
        string inputName,
        string columnName,
        List<string> assignments,
        List<SqliteParameter> parameters)
    {
        if (!patch.TryGetProperty(inputName, out var value) || value.ValueKind != JsonValueKind.String)
            return;

        var parameterName = $"@patch_{columnName}";
        assignments.Add($"{columnName} = {parameterName}");
        parameters.Add(new SqliteParameter(parameterName, value.GetString() ?? string.Empty));
    }

    private static void AddNullableStringPatch(
        JsonElement patch,
        string inputName,
        string columnName,
        List<string> assignments,
        List<SqliteParameter> parameters)
    {
        if (!patch.TryGetProperty(inputName, out var value)
            || (value.ValueKind != JsonValueKind.String && value.ValueKind != JsonValueKind.Null))
            return;

        var parameterName = $"@patch_{columnName}";
        assignments.Add($"{columnName} = {parameterName}");
        parameters.Add(new SqliteParameter(parameterName,
            value.ValueKind == JsonValueKind.Null ? DBNull.Value : value.GetString() ?? string.Empty));
    }

    private static void AddNullableLongPatch(
        JsonElement patch,
        string inputName,
        string columnName,
        List<string> assignments,
        List<SqliteParameter> parameters)
    {
        if (!patch.TryGetProperty(inputName, out var value)
            || (value.ValueKind != JsonValueKind.Number && value.ValueKind != JsonValueKind.Null))
            return;

        var parameterName = $"@patch_{columnName}";
        assignments.Add($"{columnName} = {parameterName}");
        parameters.Add(new SqliteParameter(parameterName,
            value.ValueKind == JsonValueKind.Null ? DBNull.Value : value.GetInt64()));
    }

    private static string? GetString(JsonElement parameters, string name)
    {
        return parameters.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString()
            : null;
    }

    private static long GetLong(JsonElement parameters, string name, long fallback)
    {
        return parameters.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.Number
            ? el.GetInt64()
            : fallback;
    }

    private static int GetInt(JsonElement parameters, string name)
    {
        return parameters.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.Number
            ? el.GetInt32()
            : 0;
    }
}
