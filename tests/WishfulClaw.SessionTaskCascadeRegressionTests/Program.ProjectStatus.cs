// T-454 刀 3：get_project_status 回归 —— 造固定场景，逐项对账数字。
// 「看起来对」不算判据：done / total / lastCommit / activeDispatches 全部写死期望值。
using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.SessionTaskCascadeRegressionTests;

internal static partial class Program
{
    /// <summary>
    /// 项目状态聚合的三条判据：
    /// 1. 进度只认「真完成」（completed / completed_implicit），取消、阻塞、失败都不算做完；
    /// 2. lastCommit 只从产出物里找 kind=commit，找最新的那一条，且不许跨项目；
    /// 3. 在跑的单按最近更新倒序，stage 优先取在跑的那件活所属任务。
    /// </summary>
    private static async Task RunProjectStatusSuiteAsync(string dbPath)
    {
        ExpectNoError(DbGlobalTaskTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "gt-ps-a");
            w.WriteString("title", "Status task A");
        })), "project status task A created");
        ExpectNoError(DbGlobalTaskTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "gt-ps-b");
            w.WriteString("title", "Status task B");
        })), "project status task B created");
        CreateSession(dbPath, "s-ps", title: "Status Target", projectId: "p-ps");
        CreateSession(dbPath, "s-ps-other", title: "Other Target", projectId: "p-ps-other");

        // 直接插表：这里要的是精确的状态组合，走 Create 无法造出 cancelled / completed_implicit。
        var db = DbClient.GetClient();
        SeedDispatch(db, "gd-ps-a", "gt-ps-a", "p-ps", "s-ps", "pending", null, 1_000,
            "看门禁\n顺便跑一遍回归");
        SeedDispatch(db, "gd-ps-b", "gt-ps-a", "p-ps", "s-ps", "completed",
            "[{\"kind\":\"commit\",\"value\":\"aaa111\"}]", 2_000, "第一件活");
        SeedDispatch(db, "gd-ps-c", "gt-ps-b", "p-ps", "s-ps", "in_progress", null, 3_000, "第二件活在跑");
        SeedDispatch(db, "gd-ps-d", "gt-ps-a", "p-ps", "s-ps", "cancelled", null, 4_000, "取消了");
        SeedDispatch(db, "gd-ps-e", "gt-ps-a", "p-ps", "s-ps", "completed_implicit",
            "[{\"kind\":\"finding\",\"value\":\"回归绿\"},{\"kind\":\"commit\",\"value\":\"bbb222\"}]", 5_000, "隐式完成");
        // 隔壁项目：状态是 completed，但不许混进 p-ps 的计数与 lastCommit。
        SeedDispatch(db, "gd-ps-other", "gt-ps-a", "p-ps-other", "s-ps-other", "completed",
            "[{\"kind\":\"commit\",\"value\":\"ccc333\"}]", 6_000, "别的项目");

        var status = await ReadProjectStatusAsync("p-ps");

        AssertEqual("p-ps", status.GetProperty("project_id").GetString(), "project status echoes the project id");
        AssertEqual(2, status.GetProperty("progress").GetProperty("done").GetInt32(),
            "progress counts completed + completed_implicit only (cancelled is not done)");
        AssertEqual(5, status.GetProperty("progress").GetProperty("total").GetInt32(),
            "progress total counts every dispatch of this project, not other projects");
        AssertEqual("Status task B", status.GetProperty("stage").GetString(),
            "stage follows the running dispatch's task, not the newest finished one");
        AssertEqual("bbb222", status.GetProperty("last_commit").GetProperty("value").GetString(),
            "last_commit is the newest commit in artifacts, and never borrows another project's");
        AssertEqual("gd-ps-e", status.GetProperty("last_commit").GetProperty("dispatch_id").GetString(),
            "last_commit points back to the dispatch that reported it");
        AssertEqual(5_000L, status.GetProperty("updated_at").GetInt64(),
            "updated_at is the newest dispatch change of this project");

        var active = status.GetProperty("active_dispatches").EnumerateArray().ToList();
        AssertEqual(2, active.Count, "active dispatches include pending and in_progress only");
        AssertEqual("gd-ps-c", active[0].GetProperty("dispatch_id").GetString(),
            "active dispatches are newest-first");
        AssertEqual("gd-ps-a", active[1].GetProperty("dispatch_id").GetString(),
            "active dispatches keep the older pending one last");
        AssertEqual("看门禁 顺便跑一遍回归", active[1].GetProperty("instruction").GetString(),
            "instruction preview is flattened to a single line");

        // ── 零派单的项目：字段在，但不编数字 ──
        var empty = await ReadProjectStatusAsync("p-ps-empty");
        AssertEqual(0, empty.GetProperty("progress").GetProperty("total").GetInt32(),
            "project without dispatches reports zero total");
        // 注意：wire 上 null 会被整个省略，所以这里判「没有这个字段」而不是「值为 null」。
        Assert(!empty.TryGetProperty("stage", out _),
            "project without dispatches has no stage rather than an invented one");
        Assert(!empty.TryGetProperty("last_commit", out _),
            "project without dispatches has no last_commit");
        Assert(!empty.TryGetProperty("updated_at", out _),
            "project without dispatches has no updated_at");

        // ── 缺参数：明确报错，不返回一个空壳状态 ──
        var missing = await AgentRuntimeGlobalTaskExecutor.ExecuteAsync(
            ToolCall("get_project_status", _ => { }), default, null!, CancellationToken.None);
        using (var document = JsonDocument.Parse(missing))
        {
            Assert(document.RootElement.TryGetProperty("error", out _),
                "get_project_status without projectId returns an explicit error");
        }
    }

    private static void SeedDispatch(
        DbService db, string id, string taskId, string projectId, string sessionId,
        string status, string? artifacts, long updatedAt, string instruction)
    {
        db.Execute(
            "INSERT INTO global_task_dispatches (id, global_task_id, project_id, session_id, source_session_id, kind, " +
            "instruction, status, latest_report, error, artifacts, created_at, updated_at, completed_at) VALUES " +
            "(@id, @taskId, @pid, @sid, NULL, 'work_request', @instruction, @status, NULL, NULL, @artifacts, @at, @at, NULL)",
            new Microsoft.Data.Sqlite.SqliteParameter("@id", id),
            new Microsoft.Data.Sqlite.SqliteParameter("@taskId", taskId),
            new Microsoft.Data.Sqlite.SqliteParameter("@pid", projectId),
            new Microsoft.Data.Sqlite.SqliteParameter("@sid", sessionId),
            new Microsoft.Data.Sqlite.SqliteParameter("@instruction", instruction),
            new Microsoft.Data.Sqlite.SqliteParameter("@status", status),
            new Microsoft.Data.Sqlite.SqliteParameter("@artifacts", (object?)artifacts ?? DBNull.Value),
            new Microsoft.Data.Sqlite.SqliteParameter("@at", updatedAt));
    }

    /// <summary>
    /// 走真实工具链（executor → DB）读项目状态，不直接调 DB 层。
    /// 工具出口是 `{ success, status, error }`，取 `status` 那一层再对账。
    /// </summary>
    private static async Task<JsonElement> ReadProjectStatusAsync(string projectId)
    {
        var json = await AgentRuntimeGlobalTaskExecutor.ExecuteAsync(
            ToolCall("get_project_status", w => w.WriteString("projectId", projectId)),
            default, null!, CancellationToken.None);
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
            throw new InvalidOperationException($"get_project_status failed: {error.GetString()}");
        return root.GetProperty("status").Clone();
    }
}
