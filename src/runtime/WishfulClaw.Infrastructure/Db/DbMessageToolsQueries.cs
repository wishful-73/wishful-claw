// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。五条互相独立的查询：`ListByTurns`（约 90 行）、`ListUserMessages`（约 77 行）、`SearchContent`、`ListLocator`、`LatestSummary`，外加两个小工具函数。
// 拆分方向：按查询族切 partial —— `DbMessageToolsQueries.Turns.cs`、`.UserMessages.cs`、`.Search.cs`、`.Locator.cs`。
// 未拆原因：五条共用同一份分页与形状约定，先把约定抽成静态助手再拆。
/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Infrastructure.Db;

public static partial class DbMessageTools
{
    // ─── S-276：真实用户轮的唯一判据 ───

    /// <summary>
    /// 会话轮次的判定：<c>role = 'user'</c> 且不是压缩摘要卡。
    ///
    /// 压缩摘要写库时 <c>role</c> 也是 <c>'user'</c>（<c>ContextCompression.TokenEstimation.cs</c>
    /// 的 <c>CreateSummaryWireMessage</c> —— 为的是让模型把摘要当成用户陈述来读），
    /// 但它在语义上不是用户发的话。这里数轮次的四处 SQL 都曾只看 <c>role</c>，
    /// 于是一个压缩过 20 次的会话会把「最近 5 轮」的 5 个名额全让给摘要卡，
    /// 真实消息一条都进不了窗口（S-276）。
    ///
    /// 走 <c>meta LIKE</c> 而不是加 <c>is_artifact</c> 列：加列要迁移旧库，收益不抵风险
    /// （S-276 §七-2 定案）。
    ///
    /// 渲染层同口径见 <c>src/renderer/src/lib/agent/context-compression-display.ts</c> 的
    /// <c>isRealUserTurn</c>：跨语言共用不了函数，改一处必须同步另一处，两侧都有单测钉住。
    /// </summary>
    private const string RealUserTurnPredicate =
        "role = 'user' AND (meta IS NULL OR meta NOT LIKE '%compactSummary%')";

    /// <summary>
    /// T-036：压缩摘要卡的 SQL 判据，与渲染层 <c>isCompactSummaryLikeMessage</c> 同口径。
    ///
    /// <para>新格式认 <c>meta.compactSummary</c>（<c>isCompactSummaryMessage</c>）；
    /// 老会话没有这个键，只有正文前缀 <c>[Context Memory Compressed Summary…</c>
    /// （<c>LEGACY_SUMMARY_PREFIXES</c> 的三个变体共用这个更短的前缀）。</para>
    ///
    /// <para><b>为什么前缀写成常量而不是拼接 3 个 OR</b>：SQLite 的 LIKE 里只有
    /// <c>%</c> 和 <c>_</c> 是通配符，<c>[</c> 是字面量，所以短前缀能同时覆盖
    /// <c>]</c> 结尾和无 <c>]</c> 的老变体，少两次全表扫描。</para>
    /// </summary>
    private const string SummaryMessagePredicate =
        "role = 'user' AND (meta LIKE '%\"compactSummary\"%' " +
        "OR content LIKE '[Context Memory Compressed Summary%')";

    // ─── Query ───

    public static WorkerResponse List(JsonElement parameters)
    {
        return ReadRows(parameters, role: null, paged: false);
    }

    public static WorkerResponse ListPage(JsonElement parameters)
    {
        return ReadRows(parameters, role: null, paged: true);
    }

    /// <summary>
    /// T-036：会话里**最新的一张压缩摘要卡**，最多一行。
    ///
    /// <para>存在的理由：<c>SessionSummaryPanel</c>（右侧上下文面板）在「摘要不在已加载的
    /// 轮次窗口内」时会回退去库里找摘要，原来调的是 <c>db/messages-list</c> ——
    /// 那是 <c>SELECT *</c> 无 LIMIT 的全量扫描，本仓 dev 库里最老的一个会话
    /// 单次就要搬 6.3 MB（含 base64 图片与内嵌 segments）到渲染层，只为拿其中一行。
    /// 压缩过又聊了 5 轮以上的会话每次打开面板都会走这条路。</para>
    ///
    /// <para><b>为什么在 SQL 里判而不是取回再判</b>：判据要的是 <c>meta</c> 里的一个键，
    /// 而 <c>meta</c> 是全表最宽的列（本仓 99.8 MB / 1275 行）。<c>LIKE</c> 让 SQLite
    /// 自己扫，命中一行才把该行带回来，渲染层载荷从 MB 级降到 KB 级。</para>
    ///
    /// <para>返回形状与 <c>db/messages-list</c> 一致（<c>MessageRow[]</c>，0 或 1 行），
    /// 前端可以直接复用同一套反序列化与 <c>meta</c> 合并逻辑。</para>
    /// </summary>
    public static WorkerResponse LatestSummary(JsonElement parameters)
    {
        try
        {
            var sessionId = RequireString(parameters, "sessionId");
            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            var entities = db.Query(
                "SELECT * FROM messages WHERE session_id = @sid AND " + SummaryMessagePredicate +
                " ORDER BY sort_order DESC, created_at DESC LIMIT 1",
                EntityMappers.MapMessage,
                new SqliteParameter("@sid", sessionId));

            // S-285：块结构合并回 meta —— 摘要正文在 content 里，但渲染层判「这是摘要卡」
            // 靠 meta.compactSummary，不能省这一步。
            var rows = ToRowsWithParts(db, entities);
            return WorkerResponse.Json(rows, InfrastructureJsonContext.Default.ListMessageRow);
        }
        catch (Exception)
        {
            // 与 List/ReadRows 同口径：读不到就当没有摘要，面板显示「无摘要」而不是报错。
            return WorkerResponse.Json(new List<MessageRow>(), InfrastructureJsonContext.Default.ListMessageRow);
        }
    }

    /// <summary>
    /// Lightweight locator index — returns all messages with only id/role/content/createdAt/sortOrder
    /// plus three meta flags. Used by the right-side AssistantReplyRail to render conversation turn markers.
    /// </summary>
    /// <remarks>
    /// <para><b>T-090 修复了一个静默失效</b>：这里原来用 <see cref="EntityMappers.MapMessage"/> 读一行只
    /// SELECT 了 7 列的结果集，而它按列名读 <c>meta</c> / <c>usage</c> —— <c>GetOrdinal</c> 直接抛，
    /// 又被下面的空 <c>catch</c> 吞掉，于是<b>任何会话都恒返回空数组</b>，右侧回合栏一直是空的。
    /// 主仓同源同 bug。现在改成显式构造 <see cref="MessageRow"/>，不再依赖全列映射。</para>
    ///
    /// <para><b>为什么不是「把 meta 列补进 SELECT」</b>：本仓 dev 库里 1275 行消息的 <c>meta</c>
    /// 合计 99.8 MB（老格式把 <c>segments</c> 内嵌在 meta 里），<c>content</c> 才 1.18 MB。
    /// 这条通道每次切会话都会跑一次，原样搬 meta 就是单次几十 MB 的载荷。
    /// 右侧栏真正需要的只有 <c>compactSummary</c> / <c>compactBoundary</c> / <c>compressionStatus</c>
    /// 三个标记位（见 <c>locator-utils.ts</c> 的 <c>shouldShowAssistantRailMarker</c> 与
    /// <c>estimateLocatorRowHeight</c>），所以在 SQL 里用 <c>instr</c> 判存在性，
    /// 命中时才拼一个只含这几个键的精简 meta。</para>
    ///
    /// <para>窗口内消息在前端会被 <c>messages</c> 的全量行覆盖（<c>useMessageListData.ts</c> 的
    /// <c>messageLocatorSources</c> 合并逻辑），所以精简 meta 只影响窗口外的行 —— 这正是
    /// locator 存在的意义。</para>
    /// </remarks>
    public static WorkerResponse ListLocator(JsonElement parameters)
    {
        try
        {
            var sessionId = RequireString(parameters, "sessionId");
            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            // 三个标记位用 instr 判原始 JSON 里有没有这个键名，不把 meta 本体取出来。
            //
            // ⚠️ 必须包 COALESCE：SQLite 的 `instr(NULL, x)` 返回 NULL，而 `NULL > 0` 仍是 NULL。
            // 本仓 dev 库 1275 行里 582 行的 meta 是 NULL（纯文本消息不写 meta），
            // 少了 COALESCE 就会在 GetInt64 上抛「Data is Null」，整条通道又变成空列表 ——
            // 第一版修复正是栽在这里，实测仍是 0 行。
            var rows = db.Query(
                "SELECT id, session_id, role, content, created_at, updated_at, sort_order, " +
                "  COALESCE(instr(meta, '\"compactSummary\"'), 0) > 0 AS is_summary, " +
                "  COALESCE(instr(meta, '\"compactBoundary\"'), 0) > 0 AS is_boundary, " +
                "  COALESCE(instr(meta, '\"compressionStatus\"'), 0) > 0 AS is_compression " +
                "FROM messages WHERE session_id = @sid ORDER BY sort_order ASC",
                (r) => new MessageRow
                {
                    Id = r.GetString("id"),
                    SessionId = r.GetString("session_id"),
                    Role = r.GetString("role"),
                    Content = r.GetString("content"),
                    CreatedAt = r.GetInt64("created_at"),
                    UpdatedAt = r.GetNullableInt64("updated_at"),
                    SortOrder = r.GetInt32("sort_order"),
                    Meta = BuildLocatorMeta(
                        r.GetInt64("is_summary") != 0,
                        r.GetInt64("is_boundary") != 0,
                        r.GetInt64("is_compression") != 0)
                },
                new SqliteParameter("@sid", sessionId));

            return WorkerResponse.Json(rows, InfrastructureJsonContext.Default.ListMessageRow);
        }
        catch (Exception ex)
        {
            // 不再静默：这条通道坏掉的表现是「右侧回合栏空了」，肉眼看不出来是 bug 还是没数据。
            WorkerLog.Error($"DbMessageTools.ListLocator failed: {ex.Message}");
            return WorkerResponse.Error(ex.Message);
        }
    }

    /// <summary>
    /// 拼 locator 行的精简 meta（只含三个标记位）。三个都没命中时返回 <c>null</c> ——
    /// 与「库里这行本来就没 meta」同形，渲染层两侧都按 <c>undefined</c> 处理。
    /// </summary>
    private static string? BuildLocatorMeta(bool isSummary, bool isBoundary, bool isCompression)
    {
        if (!isSummary && !isBoundary && !isCompression) return null;

        var sb = new System.Text.StringBuilder(64);
        sb.Append('{');
        var first = true;
        if (isSummary) { sb.Append("\"compactSummary\":true"); first = false; }
        if (isBoundary)
        {
            if (!first) sb.Append(',');
            sb.Append("\"compactBoundary\":true");
            first = false;
        }
        if (isCompression)
        {
            if (!first) sb.Append(',');
            sb.Append("\"compressionStatus\":true");
        }
        sb.Append('}');
        return sb.ToString();
    }

    /// <summary>
    /// Turn-based pagination: load N conversation turns before a given created_at timestamp.
    /// A "turn" = one user message + all subsequent non-user messages until the next user message.
    /// Returns messages + rangeStart (earliest created_at in the batch) + hasMore.
    /// </summary>
    public static WorkerResponse ListByTurns(JsonElement parameters)
    {
        try
        {
            var sessionId = RequireString(parameters, "sessionId");
            var turns = Math.Clamp(JsonHelpers.GetInt(parameters, "turns", 5), 1, 50);
            long? beforeCreatedAt = parameters.TryGetProperty("beforeCreatedAt", out var bca) && bca.ValueKind == JsonValueKind.Number
                ? bca.GetInt64()
                : null;

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            // Total conversation turns (real user messages) — lets the UI show the
            // loaded/total range without an extra round trip.
            // S-276: 压缩摘要卡不算轮次，否则分母虚高（实测 71 对 51）。
            var totalTurns = db.QueryScalar<int>(
                $"SELECT COUNT(*) FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate}",
                new SqliteParameter("@sid", sessionId));

            // Step 1: Find the created_at of the N most recent user messages before beforeCreatedAt
            List<long> userTimestamps;
            if (beforeCreatedAt.HasValue)
            {
                userTimestamps = db.Query(
                    $"SELECT created_at FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate} AND created_at < @before ORDER BY created_at DESC LIMIT @turns",
                    (r) => r.GetInt64(0),
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@before", beforeCreatedAt.Value),
                    new SqliteParameter("@turns", turns));
            }
            else
            {
                userTimestamps = db.Query(
                    $"SELECT created_at FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate} ORDER BY created_at DESC LIMIT @turns",
                    (r) => r.GetInt64(0),
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@turns", turns));
            }

            if (userTimestamps.Count == 0)
            {
                return WorkerResponse.Json(
                    new MessageListByTurnsResult(true, new List<MessageRow>(), 0, false, null, totalTurns),
                    InfrastructureJsonContext.Default.MessageListByTurnsResult);
            }

            // Step 2: rangeStart = earliest user created_at in this batch
            var rangeStart = userTimestamps.Min();

            // Step 3: Load all messages from rangeStart up to (but not including) beforeCreatedAt
            var messages = beforeCreatedAt.HasValue
                ? db.Query(
                    "SELECT * FROM messages WHERE session_id = @sid AND created_at >= @rangeStart AND created_at < @before ORDER BY created_at ASC",
                    EntityMappers.MapMessage,
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@rangeStart", rangeStart),
                    new SqliteParameter("@before", beforeCreatedAt.Value))
                : db.Query(
                    "SELECT * FROM messages WHERE session_id = @sid AND created_at >= @rangeStart ORDER BY created_at ASC",
                    EntityMappers.MapMessage,
                    new SqliteParameter("@sid", sessionId),
                    new SqliteParameter("@rangeStart", rangeStart));

            // Step 4: Check if there are more real user messages before rangeStart
            var hasMore = db.QueryScalar<int>(
                $"SELECT COUNT(*) FROM messages WHERE session_id = @sid AND {RealUserTurnPredicate} AND created_at < @rangeStart",
                new SqliteParameter("@sid", sessionId),
                new SqliteParameter("@rangeStart", rangeStart)) > 0;

            // S-285：块结构合并回 meta。窗口内消息数由 turns 锁定，parts 查询量固定。
            var rows = ToRowsWithParts(db, messages);
            return WorkerResponse.Json(
                new MessageListByTurnsResult(true, rows, rangeStart, hasMore, null, totalTurns),
                InfrastructureJsonContext.Default.MessageListByTurnsResult);
        }
        catch (Exception ex)
        {
            return WorkerResponse.Json(
                new MessageListByTurnsResult(false, new List<MessageRow>(), 0, false, ex.Message),
                InfrastructureJsonContext.Default.MessageListByTurnsResult);
        }
    }

    // ─── Search ───

    /// <summary>
    /// Search message content across all sessions by keyword.
    /// Returns matching messages with a snippet around the keyword and the session title.
    /// </summary>
    public static WorkerResponse SearchContent(JsonElement parameters)
    {
        try
        {
            var query = RequireString(parameters, "query");
            var limit = Math.Clamp(JsonHelpers.GetInt(parameters, "limit", 50), 1, 200);

            DbClient.EnsureInitialized(parameters);
            var db = DbClient.GetClient(parameters);

            // LIKE search on messages.content, join sessions for title
            var sql = """
                SELECT m.id, m.session_id, m.content, m.created_at,
                       s.title AS session_title
                FROM messages m
                JOIN sessions s ON s.id = m.session_id
                WHERE m.content LIKE @pattern
                ORDER BY m.created_at DESC
                LIMIT @limit
                """;

            var pattern = $"%{query}%";
            var rows = db.Query(
                sql,
                (r) =>
                {
                    var content = r.GetString("content");
                    var snippet = BuildSnippet(content, query);
                    return new MessageSearchResultRow
                    {
                        MessageId = r.GetString("id"),
                        SessionId = r.GetString("session_id"),
                        SessionTitle = r.GetString("session_title"),
                        Snippet = snippet,
                        CreatedAt = r.GetInt64("created_at")
                    };
                },
                new SqliteParameter("@pattern", pattern),
                new SqliteParameter("@limit", limit));

            return WorkerResponse.Json(
                new MessageSearchResult(true, rows, null),
                InfrastructureJsonContext.Default.MessageSearchResult);
        }
        catch (Exception ex)
        {
            return WorkerResponse.Json(
                new MessageSearchResult(false, new List<MessageSearchResultRow>(), ex.Message),
                InfrastructureJsonContext.Default.MessageSearchResult);
        }
    }

    /// <summary>
    /// Build a short snippet around the first occurrence of <paramref name="query"/>
    /// (already lowercased) within <paramref name="text"/>.
    /// 20 chars before, 30 after — mirrors OpenCowork's buildSnippet.
    /// </summary>
    private static string BuildSnippet(string text, string query)
    {
        var lower = text.ToLowerInvariant();
        var idx = lower.IndexOf(query, StringComparison.OrdinalIgnoreCase);
        if (idx == -1) return string.Empty;
        var start = Math.Max(0, idx - 20);
        var end = idx + query.Length + 30;
        var snippet = (start > 0 ? "..." : "") +
                      text.AsSpan(start, Math.Min(end, text.Length) - start).ToString().Replace("\n", " ") +
                      (end < text.Length ? "..." : "");
        return snippet;
    }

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
