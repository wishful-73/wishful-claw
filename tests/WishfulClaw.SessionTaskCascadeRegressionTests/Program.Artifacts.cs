// T-454 刀 2：dispatch 产出物（artifacts）回归 —— 写进去要能原样读回来，
// 坏 JSON 要当场被拒且不落库，老行（没回报过产出物）读回 null。
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.SessionTaskCascadeRegressionTests;

internal static partial class Program
{
    /// <summary>
    /// `artifacts` 列的契约。这条列存在的唯一理由是：调度侧要判「这单到底做完了没有」，
    /// 只能看产出物（commit / 文件 / 实核结论），不能看一句自述「我做完了」。
    /// 所以判据三条：写得进、读得回、垃圾进不来。
    /// </summary>
    private static void RunDispatchArtifactsSuite(string dbPath)
    {
        const string artifactsJson =
            "[{\"kind\":\"commit\",\"value\":\"abc1234\"},{\"kind\":\"file\",\"value\":\".wishful-work/notes/x.md\"}]";

        ExpectNoError(DbGlobalTaskTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "gt-art");
            w.WriteString("title", "Artifacts task");
        })), "artifacts task created");
        CreateSession(dbPath, "s-art", title: "Artifacts Target", projectId: "p-art");

        // ── 1. Create 带 artifacts：读回来必须是同一段东西 ──
        ExpectNoError(DbGlobalTaskDispatchTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "gd-art-1");
            w.WriteString("globalTaskId", "gt-art");
            w.WriteString("sessionId", "s-art");
            w.WriteString("instruction", "do the thing");
            w.WriteString("artifacts", artifactsJson);
        })), "dispatch created with artifacts");

        AssertEqual(artifactsJson, ArtifactsOf(dbPath, "gd-art-1"),
            "create stores artifacts and get returns them unchanged");

        // ── 2. Update 追加/替换：后写的赢 ──
        const string replaced =
            "[{\"kind\":\"commit\",\"value\":\"def5678\"},{\"kind\":\"finding\",\"value\":\"regression green\"}]";
        ExpectNoError(DbGlobalTaskDispatchTools.Update(Params(dbPath, w =>
        {
            w.WriteString("id", "gd-art-1");
            w.WriteStartObject("patch");
            w.WriteString("artifacts", replaced);
            w.WriteEndObject();
        })), "dispatch artifacts updated");
        AssertEqual(replaced, ArtifactsOf(dbPath, "gd-art-1"),
            "update replaces artifacts wholesale, not by merge");

        // ── 3. patch 里给 null = 明确清空（与「没传」区分开） ──
        ExpectNoError(DbGlobalTaskDispatchTools.Update(Params(dbPath, w =>
        {
            w.WriteString("id", "gd-art-1");
            w.WriteStartObject("patch");
            w.WriteNull("artifacts");
            w.WriteEndObject();
        })), "dispatch artifacts cleared");
        AssertEqual<string?>(null, ArtifactsOf(dbPath, "gd-art-1"),
            "patch artifacts=null clears the column instead of storing an empty array");

        // ── 4. 坏 JSON 当场拒掉，且库里的旧值不动 ──
        ExpectFailure(DbGlobalTaskDispatchTools.Update(Params(dbPath, w =>
        {
            w.WriteString("id", "gd-art-1");
            w.WriteStartObject("patch");
            w.WriteString("artifacts", "{\"kind\":\"commit\"}");
            w.WriteEndObject();
        })), "artifacts must be a JSON array", "object payload is rejected, array is required");

        ExpectFailure(DbGlobalTaskDispatchTools.Update(Params(dbPath, w =>
        {
            w.WriteString("id", "gd-art-1");
            w.WriteStartObject("patch");
            w.WriteString("artifacts", "not json at all");
            w.WriteEndObject();
        })), "artifacts is not valid JSON", "malformed json is rejected");

        AssertEqual<string?>(null, ArtifactsOf(dbPath, "gd-art-1"),
            "rejected writes leave the stored value untouched");

        // Create 侧同样拒：别让垃圾从另一个入口进来
        ExpectFailure(DbGlobalTaskDispatchTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "gd-art-bad");
            w.WriteString("globalTaskId", "gt-art");
            w.WriteString("sessionId", "s-art");
            w.WriteString("artifacts", "[{\"kind\":\"commit\"");
        })), "artifacts is not valid JSON", "create rejects malformed artifacts");

        // ── 5. 老行：列上没有值 = 没回报过，读回 null 而不是空数组 ──
        // 直接插一行不带 artifacts 的，模拟 T-454 之前写下的历史记录。
        DbClient.GetClient().Execute(
            "INSERT INTO global_task_dispatches (id, global_task_id, project_id, session_id, source_session_id, kind, " +
            "instruction, status, latest_report, error, created_at, updated_at, completed_at) VALUES " +
            "('gd-art-legacy', 'gt-art', 'p-art', 's-art', NULL, 'message', 'old row', 'completed', NULL, NULL, 1, 1, NULL)");
        AssertEqual<string?>(null, ArtifactsOf(dbPath, "gd-art-legacy"),
            "legacy row without artifacts reads back as null, not as an empty array");
    }

    /// <summary>
    /// 读一行的 artifacts 列（走真实工具链，不绕过 DTO）。
    ///
    /// 用 TryGetProperty 而不是 GetProperty：wire 序列化开着「null 不写字段」，
    /// artifacts 为空时整项都不会出现 —— 那不是丢了列，而是这一行的诚实回答是「没有」。
    /// </summary>
    private static string? ArtifactsOf(string dbPath, string dispatchId)
    {
        var response = DbGlobalTaskDispatchTools.Get(Params(dbPath, w => w.WriteString("id", dispatchId)));
        using var document = JsonDocument.Parse(response.ToJsonBytes(null));
        var dispatch = document.RootElement.GetProperty("result").GetProperty("dispatch");
        if (!dispatch.TryGetProperty("artifacts", out var artifacts))
            return null;
        return artifacts.ValueKind == JsonValueKind.Null ? null : artifacts.GetString();
    }
}
