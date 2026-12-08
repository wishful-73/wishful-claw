// T-613 —— `LatestSummary` 取「最新摘要卡」的排序契约。
//
// 改前是 `ORDER BY sort_order DESC, created_at DESC`：优先级反了。
// `messages.sort_order` 是渲染层数组下标快照（`session.messages.indexOf`），
// 部分路径写死 0，压缩插边界时还会整体错位（见 SessionRestoreTools.cs 的注释）。
// 拿它当「谁更新」的判据，一个压缩过两次的会话就会取到旧的那张卡。
//
// 改后是 `ORDER BY created_at DESC, sort_order DESC`：时间说了算，
// `sort_order` 只做同毫秒的 tie-break（压缩工件对在毫秒不够时会共用 createdAt）。
//
// 本套件钉四条（对应单据 §五）：
//   1. createdAt 递增而 sortOrder 递减 ⇒ 取 createdAt 大的那张（改前会取错，反向验证的锚点）；
//   2. createdAt 相同、sortOrder 不同 ⇒ 取 sortOrder 大的那张（tie-break 没被删）；
//   3. 单卡会话 ⇒ 仍取那一张，且只有一行（LIMIT 语义没坏）；
//   4. 无摘要卡的会话 ⇒ 返回空数组，不报错（面板显示「无摘要」那条路）。
//
// 反向验证：把 ORDER BY 改回 `sort_order DESC, created_at DESC`，断言 1 必须变红。

using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure;
using WishfulClaw.Infrastructure.Db;
using WishfulClaw.TestSupport;

namespace WishfulClaw.LatestSummaryOrderTests;

internal static class Program
{
    private static int _passed;

    public static int Main()
    {
        try
        {
            WorkerJsonHelper.ConfigureAotResolver(InfrastructureJsonContext.Default);

            var testRoot = Path.Combine(TestOutputRoot.Resolve(), $"latest-summary-{Guid.NewGuid():N}");
            Directory.CreateDirectory(testRoot);
            try
            {
                var dbPath = Path.Combine(testRoot, "regression.db");
                var initialization = DbClient.Initialize(dbPath);
                Assert(initialization.Success, $"database initializes: {initialization.Error}");

                var db = DbClient.GetClient();

                RunCreatedAtWinsSuite(db);
                RunTieBreakSuite(db);
                RunSingleCardSuite(db);
                RunNoCardSuite(db);

                Console.WriteLine($"latest-summary-order: {_passed} passed");
                return 0;
            }
            finally
            {
                TryDeleteDirectory(testRoot);
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"latest-summary-order FAILED: {ex}");
            return 1;
        }
    }

    // ─── 1. 时间优先（反向验证的锚点）──────────────────────────────

    /// <summary>
    /// 两张卡：早的那张 sort_order 更大（这正是脏数据的典型形态 ——
    /// 压缩插入边界后整体错位，早落的那张反而拿到更大的下标）。
    /// 改前会取到早的那张，改后必须取晚的。
    /// </summary>
    private static void RunCreatedAtWinsSuite(DbService db)
    {
        const string sessionId = "s-created-at-wins";
        SeedSession(db, sessionId);

        InsertSummary(db, $"{sessionId}-old", sessionId,
            createdAt: 1_000, sortOrder: 900, text: "旧的摘要");
        InsertSummary(db, $"{sessionId}-new", sessionId,
            createdAt: 2_000, sortOrder: 1, text: "新的摘要");

        var rows = CallLatestSummary(db, sessionId);
        AssertEqual(1, rows.Count, "两张卡时也只返回一行（LIMIT 1）");
        AssertEqual($"{sessionId}-new", rows[0].Id,
            "必须取 createdAt 更大的那张 —— 不是 sort_order 更大的那张");
    }

    // ─── 2. 同毫秒仍按 sort_order（tie-break 不许丢）───────────────

    /// <summary>
    /// `adjustCompactArtifactTimestamps` 在毫秒不够时会把两张卡的 createdAt 写成同一个值，
    /// 那时先后全靠 sort_order。删掉 tie-break 这条就会红。
    /// </summary>
    private static void RunTieBreakSuite(DbService db)
    {
        const string sessionId = "s-tie-break";
        SeedSession(db, sessionId);

        const long same = 5_000;
        InsertSummary(db, $"{sessionId}-a", sessionId, createdAt: same, sortOrder: 3, text: "先");
        InsertSummary(db, $"{sessionId}-b", sessionId, createdAt: same, sortOrder: 8, text: "后");

        var rows = CallLatestSummary(db, sessionId);
        AssertEqual(1, rows.Count, "同毫秒也返回一行");
        AssertEqual($"{sessionId}-b", rows[0].Id, "同毫秒时取 sort_order 更大的那张");
    }

    // ─── 3. 单卡会话 ───────────────────────────────────────────────

    private static void RunSingleCardSuite(DbService db)
    {
        const string sessionId = "s-single";
        SeedSession(db, sessionId);

        InsertSummary(db, $"{sessionId}-only", sessionId,
            createdAt: 7_000, sortOrder: 0, text: "唯一一张");

        var rows = CallLatestSummary(db, sessionId);
        AssertEqual(1, rows.Count, "单卡会话返回一行");
        AssertEqual($"{sessionId}-only", rows[0].Id, "单卡会话取到的就是它");
    }

    // ─── 4. 无摘要卡的会话 ─────────────────────────────────────────

    /// <summary>
    /// 老会话只有普通消息时，面板那条路要显示「无摘要」而不是报错。
    /// 也顺手钉住「普通用户消息不算摘要卡」（`SummaryMessagePredicate` 的口径）。
    /// </summary>
    private static void RunNoCardSuite(DbService db)
    {
        const string sessionId = "s-no-card";
        SeedSession(db, sessionId);

        InsertPlainUser(db, $"{sessionId}-u1", sessionId, createdAt: 1_000, text: "普通问题");
        InsertPlainUser(db, $"{sessionId}-u2", sessionId, createdAt: 2_000, text: "另一条普通问题");

        var rows = CallLatestSummary(db, sessionId);
        AssertEqual(0, rows.Count, "普通用户消息不该被当成摘要卡");
    }

    // ─── 调用 ─────────────────────────────────────────────────────

    /// <summary>
    /// 走真实的 IPC 入口形状：`{"sessionId": ...}`。
    /// 响应体是 `{"id":..,"result":[...]}`，逐层取到 `result` 数组。
    /// </summary>
    private static List<MessageRow> CallLatestSummary(DbService db, string sessionId)
    {
        using var paramsDoc = JsonDocument.Parse($"{{\"sessionId\":\"{sessionId}\"}}");
        var response = DbMessageTools.LatestSummary(paramsDoc.RootElement);

        using var responseDoc = JsonDocument.Parse(response.ToJsonBytes(null));
        if (!responseDoc.RootElement.TryGetProperty("result", out var result) ||
            result.ValueKind != JsonValueKind.Array)
        {
            Assert(false, $"响应里没有 result 数组：{Encoding.UTF8.GetString(response.ToJsonBytes(null))}");
            return [];
        }

        var rows = JsonSerializer.Deserialize(result.GetRawText(), InfrastructureJsonContext.Default.ListMessageRow);
        Assert(rows is not null, "result 反序列化回 List<MessageRow> 失败");
        return rows!;
    }

    // ─── 造数 ─────────────────────────────────────────────────────

    private static void SeedSession(DbService db, string sessionId)
    {
        db.Execute(
            "INSERT OR REPLACE INTO sessions (id, title, icon, mode, scope, collaboration_mode, permission_mode, " +
            "context_cap_tokens, context_cap_model_id, compression_threshold, created_at, updated_at, message_count) " +
            "VALUES (@id, @title, NULL, 'chat', 'global', 'chat', 'default', 0, NULL, 0, @t, @t, 0)",
            new SqliteParameter("@id", sessionId),
            new SqliteParameter("@title", sessionId),
            new SqliteParameter("@t", 1_000L));
    }

    /// <summary>写一张压缩摘要卡：`summary` 谓词认 `meta.compactSummary`。</summary>
    private static void InsertSummary(
        DbService db, string id, string sessionId, long createdAt, int sortOrder, string text)
    {
        db.Execute(
            "INSERT INTO messages (id, session_id, role, content, meta, created_at, updated_at, usage, sort_order) " +
            "VALUES (@id, @sid, 'user', @content, @meta, @ca, @ca, NULL, @so)",
            new SqliteParameter("@id", id),
            new SqliteParameter("@sid", sessionId),
            new SqliteParameter("@content", text),
            new SqliteParameter("@meta", "{\"compactSummary\":{}}"),
            new SqliteParameter("@ca", createdAt),
            new SqliteParameter("@so", sortOrder));
    }

    private static void InsertPlainUser(
        DbService db, string id, string sessionId, long createdAt, string text)
    {
        db.Execute(
            "INSERT INTO messages (id, session_id, role, content, meta, created_at, updated_at, usage, sort_order) " +
            "VALUES (@id, @sid, 'user', @content, NULL, @ca, @ca, NULL, 0)",
            new SqliteParameter("@id", id),
            new SqliteParameter("@sid", sessionId),
            new SqliteParameter("@content", text),
            new SqliteParameter("@ca", createdAt));
    }

    // ─── 断言 ─────────────────────────────────────────────────────

    private static void Assert(bool condition, string label)
    {
        if (!condition) throw new InvalidOperationException($"断言失败：{label}");
        _passed++;
    }

    private static void AssertEqual<T>(T expected, T actual, string label)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
            throw new InvalidOperationException($"断言失败：{label}（期望 {expected}，实际 {actual}）");
        _passed++;
    }

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            SqliteConnection.ClearAllPools();
            Directory.Delete(path, recursive: true);
        }
        catch
        {
            // 临时目录清不掉不影响判定。
        }
    }
}
