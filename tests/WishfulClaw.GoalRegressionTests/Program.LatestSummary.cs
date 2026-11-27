// Goal 回归：T-036 摘要兜底查询（db/messages-latest-summary）。
//
// 这条通道替掉了 SessionSummaryPanel 里原来的 dbLoadMessages（db/messages-list，
// 无 LIMIT 的 SELECT *）。判据从渲染层下沉到了 SQL，所以必须把「哪些行算摘要卡」
// 这件事钉死在测试里 —— 判据写错会让面板显示错误的摘要，或者干脆不显示。
//
// 只用手工插入的行验证，不依赖种子库：
//   - 老会话只有正文前缀，没有 meta.compactSummary；
//   - 新会话两者都有；
//   - 真实用户轮次的 meta 不含 compactSummary，但正文里可能出现同样的字眼，
//     不能被误判成摘要（role 与内容两边都要挡住）。
using System.Text.Json;
using Microsoft.Data.Sqlite;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.GoalRegressionTests;

internal static partial class Program
{
    private static void RunLatestSummarySuite()
    {
        var db = DbClient.GetClient();

        // 会话本身不参与判据，但 messages.session_id 要有个能用的值；不给 FK，
        // 这里仍插一行，避免将来加了 FK 才发现测试悄悄退化成「全表命中」。
        db.Execute(
            "INSERT OR IGNORE INTO sessions (id, project_id, title, mode, created_at, updated_at) " +
            "VALUES ('session-summary-t036', 'project-a', 'Summary', 'chat', 1, 1)");

        // 老格式摘要：只有正文前缀（LEGACY_SUMMARY_PREFIXES 的第三个变体不带 ']'）。
        InsertSummaryFixtureMessage(
            db,
            id: "msg-summary-legacy",
            content: "[Context Memory Compressed Summary\n老会话的压缩摘要正文",
            metaJson: null,
            role: "user",
            createdAt: 100,
            sortOrder: 100);

        // 新格式摘要：meta.compactSummary 存在，正文是普通摘要文本。
        InsertSummaryFixtureMessage(
            db,
            id: "msg-summary-new",
            content: "新格式的压缩摘要正文",
            metaJson: "{\"compactSummary\":{\"version\":2}}",
            role: "user",
            createdAt: 200,
            sortOrder: 200);

        // 之后的真实用户轮次：正文里带同样的字眼，meta 不含 compactSummary。
        // 摘要判据不能把它当成摘要，否则面板会显示用户消息当摘要。
        InsertSummaryFixtureMessage(
            db,
            id: "msg-real-user-after",
            content: "我引用一下 [Context Memory Compressed Summary 这句话，但这只是聊天正文",
            metaJson: "{\"source\":\"manual\"}",
            role: "user",
            createdAt: 300,
            sortOrder: 300);

        // assistant 行即使带前缀也不是摘要卡（role 守卫）。
        InsertSummaryFixtureMessage(
            db,
            id: "msg-assistant-prefix",
            content: "[Context Memory Compressed Summary 助手复述",
            metaJson: null,
            role: "assistant",
            createdAt: 400,
            sortOrder: 400);

        var latest = QueryLatestSummary("session-summary-t036");
        AssertEqual(1, latest.GetArrayLength(),
            "latest summary query returns exactly one row, never the whole session");
        AssertEqual("msg-summary-new", latest[0].GetProperty("id").GetString(),
            "latest summary query picks the newest summary card, not the newest message");

        // 只留老格式：正文前缀照样命中（老库没有 meta.compactSummary）。
        db.Execute(
            "UPDATE messages SET content = '普通用户消息', meta = NULL WHERE id = 'msg-summary-new'");
        var legacyOnly = QueryLatestSummary("session-summary-t036");
        AssertEqual(1, legacyOnly.GetArrayLength(),
            "legacy prefix still matches when no structured summary exists");
        AssertEqual("msg-summary-legacy", legacyOnly[0].GetProperty("id").GetString(),
            "legacy summary identified by content prefix");

        // 全文里到处是同样字眼但都不是摘要：返回空数组，不是抛错、也不是返回一条真实消息。
        db.Execute(
            "UPDATE messages SET content = REPLACE(content, '[Context Memory Compressed Summary', '[无关前缀') " +
            "WHERE session_id = 'session-summary-t036'");
        var none = QueryLatestSummary("session-summary-t036");
        AssertEqual(0, none.GetArrayLength(),
            "no summary card means empty array, so the panel falls back to 'no summary'");

        // 会话隔离：别的会话有摘要，也不能被这条查询带出来。
        db.Execute(
            "INSERT OR IGNORE INTO sessions (id, project_id, title, mode, created_at, updated_at) " +
            "VALUES ('session-summary-other', 'project-a', 'Other', 'chat', 1, 1)");
        InsertSummaryFixtureMessage(
            db,
            id: "msg-summary-other",
            content: "[Context Memory Compressed Summary\n另一个会话",
            metaJson: null,
            role: "user",
            createdAt: 500,
            sortOrder: 500,
            sessionId: "session-summary-other");
        AssertEqual(0, QueryLatestSummary("session-summary-t036").GetArrayLength(),
            "summary from another session never leaks through session_id filter");
        AssertEqual(1, QueryLatestSummary("session-summary-other").GetArrayLength(),
            "other session sees its own summary");
    }

    private static void InsertSummaryFixtureMessage(
        DbService db,
        string id,
        string content,
        string? metaJson,
        string role,
        long createdAt,
        long sortOrder,
        string sessionId = "session-summary-t036")
    {
        db.Execute(
            "INSERT OR REPLACE INTO messages (id, session_id, role, content, meta, created_at, sort_order) " +
            "VALUES (@id, @sid, @role, @content, @meta, @created, @sort)",
            new SqliteParameter("@id", id),
            new SqliteParameter("@sid", sessionId),
            new SqliteParameter("@role", role),
            new SqliteParameter("@content", content),
            new SqliteParameter("@meta", (object?)metaJson ?? DBNull.Value),
            new SqliteParameter("@created", createdAt),
            new SqliteParameter("@sort", sortOrder));
    }

    /// <summary>
    /// 走真实的 handler（DbMessageTools.LatestSummary），读它吐出来的协议 JSON，
    /// 而不是直接跑 SQL —— 判据必须钉在对外契约上，SQL 改写法时测试依然有效。
    /// </summary>
    private static JsonElement QueryLatestSummary(string sessionId)
    {
        using var parameters = JsonDocument.Parse(
            JsonSerializer.Serialize(new { sessionId }));
        var response = DbMessageTools.LatestSummary(parameters.RootElement);
        var bytes = response.ToJsonBytes(null);
        using var document = JsonDocument.Parse(bytes);
        return document.RootElement.GetProperty("result").Clone();
    }
}
