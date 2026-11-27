// 用户侧历史发言查询（S-301）。从 DbMessageToolsQueries.cs 拆出来的。
//
// 拆的理由：这条查询服务的是**另一个消费者** —— agent 回看用户说过什么，而不是渲染器分页。
// 它自带一套判据：粘贴块要折叠成占位（否则几千字原文当 JSON 进上下文）、附件要走
// attachmentSummary 告知体量、图片块要计数。这些与主文件的分页约定零重叠。
//
// 用 partial：同一个 DbMessageTools 静态类，Worker 路由按方法名分发，调用方无关。
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Infrastructure.Db;

public static partial class DbMessageTools
{
    // ─── S-301：用户侧历史发言（给 agent 回看用） ───

    /// <summary>
    /// 折叠的粘贴块在库里的形态是 <c>&lt;pasted-block&gt;{"label":…,"text":…}&lt;/pasted-block&gt;</c>
    /// （<c>src/renderer/src/lib/select-file-tags.ts:45</c>）。那是给聊天窗渲染 chip 用的，
    /// 原样喂给模型等于把用户粘贴的几千字原文当 JSON 塞进上下文。这里整体换成一个占位，
    /// 正文保持可读，真实体量走 <c>attachmentSummary</c> 告知。
    ///
    /// <para>渲染侧同一个正则的 C# 版本 —— 改一处必须同步另一处（S-301 §四）。</para>
    /// </summary>
    private static readonly Regex PastedBlockTagRe = new(
        @"<pasted-block>([\s\S]*?)</pasted-block>",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    /// <summary>
    /// S-301：当前会话里**用户自己**说过的话。
    ///
    /// <para>存在的理由：上下文压缩之后，用户早期说过的话就离开了上下文，agent 于是重复
    /// 问已经定过的事。这里把「用户说过什么」从库里捞回来，<b>只捞 user 侧</b> ——
    /// assistant 回复该由 agent 自己的记忆与摘要承担。</para>
    ///
    /// <para><b>与 <see cref="ListByTurns"/> 是并列新增，不是改造</b>：那个是前端分页加载
    /// 的接口，返回整轮全部内容（assistant 正文 + 工具块 + 思考流），单轮上万 token；
    /// 前端历史加载依赖它，改它等于连带 S-276 的分页逻辑一起翻车。</para>
    ///
    /// <para><b>时区</b>：<c>created_at</c> 是 unix 毫秒，而用户说的「今天」是他本地时区的
    /// 00:00→24:00。按 UTC 切日会把北京时间早上 7 点的话算到前一天，所以这里必须
    /// <c>SpecifyKind(Local)</c> 再换算 —— 直接 <c>parsed.ToUniversalTime()</c> 会因为
    /// <c>DateOnly.ToDateTime</c> 给的 <c>Kind=Unspecified</c> 而按本地解释两次，出现偏移。</para>
    /// </summary>
    public static WorkerResponse ListUserMessages(JsonElement parameters)
    {
        try
        {
            var sessionId = RequireString(parameters, "sessionId");
            var limit = Math.Clamp(JsonHelpers.GetInt(parameters, "limit", 50), 1, 200);
            var date = JsonHelpers.GetString(parameters, "date")?.Trim();

            long? dayStart = null;
            long dayEnd = 0;
            if (!string.IsNullOrEmpty(date))
            {
                if (!DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture,
                        DateTimeStyles.None, out var parsedDate))
                {
                    // 不静默当成今天 —— 模型传错格式必须让它自己纠正。
                    return WorkerResponse.Json(
                        new MessageListUserResult(false, new List<MessageUserRow>(), false, 0,
                            $"date must be YYYY-MM-DD, got \"{date}\"."),
                        InfrastructureJsonContext.Default.MessageListUserResult);
                }

                var localStart = parsedDate.ToDateTime(TimeOnly.MinValue, DateTimeKind.Local);
                dayStart = new DateTimeOffset(localStart).ToUnixTimeMilliseconds();
                dayEnd = new DateTimeOffset(localStart.AddDays(1)).ToUnixTimeMilliseconds();
            }

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            var total = dayStart.HasValue
                ? db.QueryScalar<int>(
                    $"SELECT COUNT(*) FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate} " +
                    "AND created_at >= @start AND created_at < @end",
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@start", dayStart.Value),
                    new SqliteParameter("@end", dayEnd))
                : db.QueryScalar<int>(
                    $"SELECT COUNT(*) FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate}",
                    new SqliteParameter("@sid", sessionId));

            List<MessageUserRow> rows;
            if (dayStart.HasValue)
            {
                rows = db.Query(
                    $"SELECT content, meta, created_at FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate} " +
                    "AND created_at >= @start AND created_at < @end ORDER BY created_at ASC, sort_order ASC LIMIT @limit",
                    MapUserRow,
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@start", dayStart.Value),
                    new SqliteParameter("@end", dayEnd),
                    new SqliteParameter("@limit", limit));
            }
            else
            {
                // 不传日期 ⇒ 最近 limit 条。SQL 走倒序取，再反转回正序，模型读起来才顺。
                rows = db.Query(
                    $"SELECT content, meta, created_at FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate} " +
                    "ORDER BY created_at DESC, sort_order DESC LIMIT @limit",
                    MapUserRow,
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@limit", limit));
                rows.Reverse();
            }

            return WorkerResponse.Json(
                new MessageListUserResult(true, rows, total > rows.Count, total, null),
                InfrastructureJsonContext.Default.MessageListUserResult);
        }
        catch (Exception ex)
        {
            return WorkerResponse.Json(
                new MessageListUserResult(false, new List<MessageUserRow>(), false, 0, ex.Message),
                InfrastructureJsonContext.Default.MessageListUserResult);
        }
    }

    private static MessageUserRow MapUserRow(SqliteDataReader r)
    {
        var content = r.GetString("content");
        var meta = r.GetNullableString("meta");
        var (text, pastedChars) = FlattenPastedBlocks(content);
        return new MessageUserRow(
            r.GetInt64("created_at"),
            text,
            BuildAttachmentSummary(meta, pastedChars));
    }

    /// <summary>
    /// 把折叠粘贴块换成人能读的占位，并回报这些块合计多少字。
    /// 解析不出 payload 的标签（脏数据 / 手工编辑过）退化成「[粘贴]」，不抛。
    /// </summary>
    private static (string Text, int PastedChars) FlattenPastedBlocks(string content)
    {
        if (content.Length == 0 || content.IndexOf("<pasted-block>", StringComparison.OrdinalIgnoreCase) < 0)
        {
            return (content, 0);
        }

        var pastedChars = 0;
        var text = PastedBlockTagRe.Replace(content, match =>
        {
            var chars = ReadPastedTextLength(match.Groups[1].Value);
            pastedChars += chars;
            return chars > 0 ? $"[粘贴 · {chars} 字]" : "[粘贴]";
        });
        return (text, pastedChars);
    }

    /// <summary>
    /// 标签里的 payload 是 <c>{"label":…,"text":…}</c>，且经 <c>encodeTagText</c>
    /// 转义过（<c>&amp;</c> / <c>&lt;</c> / <c>&gt;</c>）。先反转义再解析，顺序不能倒 ——
    /// 先解 <c>&amp;lt;</c> 会把一个转义过的字面量 <c>&amp;lt;</c> 误还原成 <c>&lt;</c>。
    /// </summary>
    private static int ReadPastedTextLength(string encodedPayload)
    {
        try
        {
            var json = encodedPayload
                .Replace("&lt;", "<", StringComparison.Ordinal)
                .Replace("&gt;", ">", StringComparison.Ordinal)
                .Replace("&amp;", "&", StringComparison.Ordinal);
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return 0;
            if (!doc.RootElement.TryGetProperty("text", out var textEl) ||
                textEl.ValueKind != JsonValueKind.String)
            {
                return 0;
            }
            return textEl.GetString()?.TrimEnd().Length ?? 0;
        }
        catch
        {
            return 0;
        }
    }

    /// <summary>
    /// 附件摘要：<c>null</c> / <c>"图片 ×1"</c> / <c>"粘贴 400 字"</c> / <c>"图片 ×1，粘贴 400 字"</c>。
    ///
    /// <para>没有这一项，PM 看到用户说「你看看这个」完全不知道在说什么（S-301 §4.1）。
    /// 图片数从 <c>meta.content</c> 的块数组数 —— 用户消息的图片块存在那里
    /// （<c>chat-store/db-helpers.ts:136</c> 的 <c>meta.content</c>），不在正文里。</para>
    /// </summary>
    private static string? BuildAttachmentSummary(string? metaJson, int pastedChars)
    {
        var parts = new List<string>(2);
        var images = CountImageBlocks(metaJson);
        if (images > 0) parts.Add($"图片 ×{images}");
        if (pastedChars > 0) parts.Add($"粘贴 {pastedChars} 字");
        return parts.Count == 0 ? null : string.Join("，", parts);
    }

    private static int CountImageBlocks(string? metaJson)
    {
        if (string.IsNullOrEmpty(metaJson)) return 0;
        try
        {
            using var doc = JsonDocument.Parse(metaJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return 0;
            if (!doc.RootElement.TryGetProperty("content", out var contentEl) ||
                contentEl.ValueKind != JsonValueKind.Array)
            {
                return 0;
            }

            var count = 0;
            foreach (var block in contentEl.EnumerateArray())
            {
                if (block.ValueKind == JsonValueKind.Object &&
                    block.TryGetProperty("type", out var typeEl) &&
                    typeEl.ValueKind == JsonValueKind.String &&
                    string.Equals(typeEl.GetString(), "image", StringComparison.Ordinal))
                {
                    count++;
                }
            }
            return count;
        }
        catch
        {
            return 0;
        }
    }
}
