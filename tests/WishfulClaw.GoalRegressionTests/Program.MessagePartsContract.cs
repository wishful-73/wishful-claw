// Goal 回归：T-035 写入侧块结构契约。
//
// 背景（详见 docs/progress/w3-iter-2.md 的 T-035 章节）：老格式消息把 `segments` 和
// `toolCalls` 并排写进 meta，同一批工具调用存了两遍（dev 库 354 行 / 98.4 MB）。
// 批量迁移被实测否决两次（删 toolCalls 会静默丢老行的工具输出；真迁进 parts 会被
// EncodeSeq 的 kindOrder 重排 128 行的段序），所以 T-035 的落地形态是
// 「只管写入侧 + 钉住读侧那条让迁移不成立的判据」。本文件钉四件事：
//
//   1. 新写入只产出 segments 一种块结构，toolCalls 不再落 meta；
//   2. 读回形状不变（渲染层与 wire 侧照旧能拿到 toolCalls）；
//   3. MergePartsIntoMeta 在 parts 为空时原样返回 meta —— 看着像小事，
//      实则是「只删 toolCalls」方案会静默丢数据的根本原因。谁把它改成「无条件重建」，
//      502 行老消息的工具调用就全没了。
//   4. 走 worker 真实入口（db/messages-add + db/messages-list），不是自己拼 SQL 复现。
using System.Text.Json;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.GoalRegressionTests;

internal static partial class Program
{
    private static void RunMessagePartsContractSuite()
    {
        var db = DbClient.GetClient();

        const string legacyMeta =
            "{\"thinking\":\"想一下\",\"segments\":[" +
            "{\"type\":\"thinking\",\"iteration\":1,\"thinking\":\"先看目录\"}," +
            "{\"type\":\"tool_use\",\"iteration\":1,\"toolCallId\":\"call-a\",\"toolName\":\"read_file\"," +
            "\"input\":{\"path\":\"a.txt\"},\"status\":\"completed\",\"output\":\"hello\",\"completedAt\":20}," +
            "{\"type\":\"text\",\"iteration\":1,\"text\":\"好了\"}]," +
            "\"toolCalls\":[{\"id\":\"call-a\",\"name\":\"read_file\",\"input\":{\"path\":\"a.txt\"}," +
            "\"status\":\"completed\",\"output\":\"hello\",\"completedAt\":20}]}";

        // ── 1. 写入侧：SplitMeta 只留 segments，toolCalls 不落 meta ──
        var (stripped, parts) = DbMessageParts.SplitMeta(legacyMeta, 0);
        Assert(stripped is not null, "T-035: split meta is not null");
        using (var doc = JsonDocument.Parse(stripped!))
        {
            Assert(!doc.RootElement.TryGetProperty("toolCalls", out _),
                "T-035: new writes never persist toolCalls in meta — segments is the single source");
            Assert(!doc.RootElement.TryGetProperty("segments", out _),
                "T-035: segments leaves meta entirely (both block fields move into message_parts)");
            AssertEqual("想一下", doc.RootElement.GetProperty("thinking").GetString(),
                "T-035: non-block fields survive the split untouched");
        }
        AssertEqual(3, parts.Count,
            "T-035: every segment becomes exactly one part row (no duplication)");

        // 剥完之后不能再被当成「自带块结构」—— 否则 Upsert 会把它原样写回旧形态。
        Assert(!DbMessageParts.HasBlockStructure(stripped),
            "T-035: split meta no longer counts as legacy block structure");

        // ── 2. 读回形状不变：toolCalls 必须能从 parts 重建 ──
        var rebuilt = DbMessageParts.MergePartsIntoMeta(stripped, parts);
        Assert(rebuilt is not null, "T-035: rebuilt meta is not null");
        using (var doc = JsonDocument.Parse(rebuilt!))
        {
            var calls = doc.RootElement.GetProperty("toolCalls");
            AssertEqual(1, calls.GetArrayLength(),
                "T-035: toolCalls is rebuilt from tool_use segments on read");
            AssertEqual("call-a", calls[0].GetProperty("id").GetString(),
                "T-035: rebuilt toolCall keeps its id");
            AssertEqual("hello", calls[0].GetProperty("output").GetString(),
                "T-035: rebuilt toolCall keeps its output");
            AssertEqual(3, doc.RootElement.GetProperty("segments").GetArrayLength(),
                "T-035: segments come back from parts as well");
        }

        // ── 3. 关键判据：parts 为空时原样返回，绝不「重建」成空数组 ──
        //
        // 这就是「只删 meta.toolCalls」方案作废的原因：502 行老消息在 message_parts 里
        // 一行都没有，若这里改成无条件重建，读出来就是 {"segments":[],"toolCalls":[]}，
        // 历史工具调用全部消失，而且没有任何报错。
        AssertEqual(legacyMeta, DbMessageParts.MergePartsIntoMeta(legacyMeta, []),
            "T-035: MergePartsIntoMeta returns meta verbatim when there are no parts — " +
            "legacy rows depend on this to keep their toolCalls");

        // ── 4. 老格式分流判据不变：meta 自带块结构的行仍被识别为老格式 ──
        Assert(DbMessageParts.HasBlockStructure(legacyMeta),
            "T-035: legacy meta still reads as block structure, so upsert keeps it in place");

        // ── 5. 端到端：走 worker 真实入口写入 + 读回 ──
        //
        // 刻意不建 sessions 行：messages.session_id 没有 FK，而 IncrementMessageCount 在
        // 查不到 session 时直接返回 —— 少造一份 session 就少一处与 MapSession 列序耦合的
        // 假数据。这条用例要验的是 meta/parts 的读写形状，不是会话计数。
        var sessionId = "session-parts-t035";
        var messageId = "msg-parts-t035";

        try
        {
            var addResult = DbMessageTools.Add(BuildJson(writer =>
            {
                writer.WriteStartObject();
                writer.WriteString("id", messageId);
                writer.WriteString("sessionId", sessionId);
                writer.WriteString("role", "assistant");
                writer.WriteString("content", "正文");
                writer.WriteString("meta", legacyMeta);
                writer.WriteNumber("createdAt", 900);
                writer.WriteNumber("sortOrder", 900);
                writer.WriteEndObject();
            }));
            var addJson = ReadWorkerResult(addResult);
            AssertEqual(true, addJson.GetProperty("success").GetBoolean(),
                "T-035: db/messages-add succeeded: " + addJson.ToString());

            var storedMeta = db.QueryScalar<string?>(
                "SELECT meta FROM messages WHERE id = @id",
                new Microsoft.Data.Sqlite.SqliteParameter("@id", messageId));
            Assert(storedMeta is not null, "T-035: row is in the table");
            Assert(!storedMeta!.Contains("\"toolCalls\""),
                "T-035: stored meta carries no toolCalls — the duplicate never reaches disk");
            Assert(!storedMeta.Contains("\"segments\""),
                "T-035: stored meta carries no segments either (both moved into message_parts)");

            var partRows = db.QueryScalar<long>(
                "SELECT COUNT(*) FROM message_parts WHERE message_id = @id",
                new Microsoft.Data.Sqlite.SqliteParameter("@id", messageId));
            AssertEqual(3L, partRows, "T-035: all three segments landed in message_parts");

            // 读回：渲染层与 wire 侧拿到的形状必须完整
            var listJson = ReadWorkerResult(DbMessageTools.List(BuildJson(writer =>
            {
                writer.WriteStartObject();
                writer.WriteString("sessionId", sessionId);
                writer.WriteEndObject();
            })));
            JsonElement only = default;
            var found = false;
            foreach (var row in listJson.EnumerateArray())
            {
                if (row.GetProperty("id").GetString() != messageId) continue;
                only = row.Clone();
                found = true;
                break;
            }
            Assert(found, "T-035: db/messages-list returns the fixture row");

            using (var metaDoc = JsonDocument.Parse(only.GetProperty("meta").GetString()!))
            {
                AssertEqual(3, metaDoc.RootElement.GetProperty("segments").GetArrayLength(),
                    "T-035: read path returns all three segments");
                AssertEqual(1, metaDoc.RootElement.GetProperty("toolCalls").GetArrayLength(),
                    "T-035: read path returns the rebuilt toolCalls");
                AssertEqual("hello",
                    metaDoc.RootElement.GetProperty("toolCalls")[0].GetProperty("output").GetString(),
                    "T-035: rebuilt toolCall keeps its output end to end");
            }
        }
        finally
        {
            db.Execute("DELETE FROM message_parts WHERE message_id = @id",
                new Microsoft.Data.Sqlite.SqliteParameter("@id", messageId));
            db.Execute("DELETE FROM messages WHERE id = @id",
                new Microsoft.Data.Sqlite.SqliteParameter("@id", messageId));
            db.Execute("DELETE FROM sessions WHERE id = @sid",
                new Microsoft.Data.Sqlite.SqliteParameter("@sid", sessionId));
        }
    }

    /// <summary>把 <see cref="WorkerResponse"/> 的 result 读成 JsonElement。</summary>
    private static JsonElement ReadWorkerResult(WishfulClaw.Contracts.WorkerResponse response)
    {
        using var doc = JsonDocument.Parse(response.ToJsonBytes(null));
        return doc.RootElement.GetProperty("result").Clone();
    }

    private static JsonElement BuildJson(Action<Utf8JsonWriter> write)
    {
        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            write(writer);
        }
        using var doc = JsonDocument.Parse(buffer.WrittenMemory);
        return doc.RootElement.Clone();
    }
}
