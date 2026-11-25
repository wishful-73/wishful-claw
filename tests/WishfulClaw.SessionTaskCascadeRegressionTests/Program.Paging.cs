// T-454 刀 1：dispatch 分页回归（120 条造数 → 旧形状不变、新形状带 total、offset 真的翻页、limit 被夹住）。
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.SessionTaskCascadeRegressionTests;

internal static partial class Program
{
    /// <summary>
    /// `list_global_dispatches` 的分页契约。
    ///
    /// 三条必须同时成立，少一条都得回退：
    /// 1. 不传 `limit` 时形状与今天完全一致（裸数组）—— 任务板与旧测试都按数组读；
    /// 2. 传 `limit` 时回 `{ dispatches, total, limit, offset }`，且 `total` 不受分页影响；
    /// 3. `offset` 真的跳过前面的行，`limit` 超过上限被夹到 `MaxPageSize`。
    /// </summary>
    private static void RunDispatchPagingSuite(string dbPath)
    {
        const int seeded = 120;

        ExpectNoError(DbGlobalTaskTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "gt-page");
            w.WriteString("title", "Paging task");
        })), "paging task created");
        CreateSession(dbPath, "s-page", title: "Paging Target", projectId: "p-page");

        // 直接插表：这里要的是「条数够多」，走 Create 会多 120 行 PASS 日志，
        // 也会把派发时间线写满，对分页判据没有任何增益。
        var db = DbClient.GetClient();
        for (var index = 0; index < seeded; index++)
        {
            db.Execute(
                "INSERT INTO global_task_dispatches (id, global_task_id, project_id, session_id, source_session_id, kind, " +
                "instruction, status, latest_report, error, created_at, updated_at, completed_at) VALUES " +
                "(@id, 'gt-page', 'p-page', 's-page', NULL, 'message', @instruction, 'pending', NULL, NULL, @at, @at, NULL)",
                new Microsoft.Data.Sqlite.SqliteParameter("@id", $"gd-page-{index:D3}"),
                new Microsoft.Data.Sqlite.SqliteParameter("@instruction", $"dispatch {index}"),
                // updated_at 递增 = 顺序确定：DESC 之下第 0 条一定是 119。
                new Microsoft.Data.Sqlite.SqliteParameter("@at", 1_700_000_000_000L + index));
        }

        // ── 1. 不传 limit：旧形状、一条不少 ──
        var legacy = ResultArray(DbGlobalTaskDispatchTools.List(
            Params(dbPath, w => w.WriteString("globalTaskId", "gt-page"))));
        AssertEqual(seeded, legacy.Count, "dispatch list without limit keeps the legacy array shape");

        // ── 2. 传 limit：分页对象 + total ──
        var firstPage = ResultObject(DbGlobalTaskDispatchTools.List(Params(dbPath, w =>
        {
            w.WriteString("globalTaskId", "gt-page");
            w.WriteNumber("limit", 10);
        })));
        AssertEqual(seeded, firstPage.GetProperty("total").GetInt32(), "paged list reports the unfiltered total");
        AssertEqual(10, firstPage.GetProperty("limit").GetInt32(), "paged list echoes the requested limit");
        AssertEqual(0, firstPage.GetProperty("offset").GetInt32(), "paged list defaults offset to zero");
        var firstRows = firstPage.GetProperty("dispatches").EnumerateArray().ToList();
        AssertEqual(10, firstRows.Count, "paged list returns at most `limit` rows");
        AssertEqual("gd-page-119", firstRows[0].GetProperty("id").GetString(),
            "first page starts at the newest row");

        // ── 3. offset 真的翻页：尾页拿到最早的 10 条 ──
        var lastPage = ResultObject(DbGlobalTaskDispatchTools.List(Params(dbPath, w =>
        {
            w.WriteString("globalTaskId", "gt-page");
            w.WriteNumber("limit", 10);
            w.WriteNumber("offset", seeded - 10);
        })));
        var lastRows = lastPage.GetProperty("dispatches").EnumerateArray().ToList();
        AssertEqual(10, lastRows.Count, "last page returns the remaining rows");
        AssertEqual("gd-page-009", lastRows[0].GetProperty("id").GetString(),
            "offset skips the newest rows");
        AssertEqual(seeded, lastPage.GetProperty("total").GetInt32(), "total ignores offset");

        // ── 4. limit 被夹到上限，避免把 1MB 问题换个参数名搬回来 ──
        var clamped = ResultObject(DbGlobalTaskDispatchTools.List(Params(dbPath, w =>
        {
            w.WriteString("globalTaskId", "gt-page");
            w.WriteNumber("limit", 100_000);
        })));
        AssertEqual(DbGlobalTaskDispatchTools.MaxPageSize, clamped.GetProperty("limit").GetInt32(),
            "limit is clamped to MaxPageSize");
        AssertEqual(seeded, clamped.GetProperty("dispatches").GetArrayLength(),
            "clamped page still returns every existing row");
    }

    /// <summary>读回 `{ result: {...} }` 里的对象本体 —— 分页形状用它，数组形状用 `ResultArray`。</summary>
    private static JsonElement ResultObject(WorkerResponse response)
    {
        using var document = JsonDocument.Parse(response.ToJsonBytes(null));
        return document.RootElement.GetProperty("result").Clone();
    }
}
