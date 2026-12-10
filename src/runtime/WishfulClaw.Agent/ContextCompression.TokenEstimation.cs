using System;
using System.Collections.Generic;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// Token estimation utilities for context compression.
/// </summary>
public static partial class ContextCompression
{
    // ── Token estimation (from Reasonix) ──

    internal static int EstimateMessageTokens(AgentRuntimeChatMessage message)
    {
        var total = 4;
        total += EstimateTextTokens(message.Text);
        foreach (var tu in message.ToolUses)
        {
            total += 8;
            total += EstimateTextTokens(tu.Id);
            total += EstimateTextTokens(tu.Name);
            total += EstimateTextTokens(tu.Input.GetRawText());
        }
        foreach (var tr in message.ToolResults)
        {
            total += 4;
            total += EstimateTextTokens(tr.ToolUseId);
            total += EstimateContentTokens(tr.Content);
        }
        return total;
    }

    /// <summary>
    /// tool_result 的 content。
    ///
    /// T-627 §4.3：以前整段 `GetRawText()` 一起算 —— 一张截图里 2.7 M 个 base64 字符
    /// 直接变成 270 万 token，刚读到的图就被判「超大」占位。现在 image 块按尺寸档
    /// 给固定值，只有文本才过估算器。
    /// </summary>
    private static int EstimateContentTokens(JsonElement content)
    {
        if (content.ValueKind != JsonValueKind.Array)
        {
            return EstimateTextTokens(content.ValueKind == JsonValueKind.String
                ? content.GetString() ?? ""
                : content.GetRawText());
        }

        var total = 0;
        foreach (var block in content.EnumerateArray())
        {
            if (block.ValueKind != JsonValueKind.Object)
            {
                total += EstimateTextTokens(block.GetRawText());
                continue;
            }

            switch (JsonHelpers.GetString(block, "type"))
            {
                case "image":
                    total += EstimateImageTokens(block);
                    break;
                case "text":
                    total += EstimateTextTokens(JsonHelpers.GetString(block, "text") ?? "");
                    break;
                default:
                    // 未知块保持旧的保守口径：认不出就不能当它是空的。
                    total += EstimateTextTokens(block.GetRawText());
                    break;
            }
        }
        return total;
    }

    internal static int EstimateMessagesTokens(List<AgentRuntimeChatMessage> messages)
    {
        var total = 0;
        foreach (var m in messages)
            total += EstimateMessageTokens(m);
        return total;
    }

    internal static int EstimateTextTokens(string text)
    {
        if (string.IsNullOrEmpty(text))
            return 0;
        // T-627 §4.3：以前是 `Math.Max(len/4, len)`，对纯 ASCII 恒等于「每字符 1 token」——
        // 英文和 base64 被高估近 4 倍。现在只有含 CJK/全角等宽字符时才取保守值。
        var byChars = (text.Length + 3) / 4;
        return ContainsWideChars(text) ? text.Length : byChars;
    }

    /// <summary>
    /// 是否含 CJK / 假名 / 钢文 / 全角符号 / emoji。这些字符的 UTF-8 字节更多，
    /// 按字计（≈1 token/字）比按 4 字符计更接近实际。
    /// </summary>
    private static bool ContainsWideChars(string text)
    {
        foreach (var ch in text)
        {
            if (ch >= 0x2E80) return true;   // CJK 部首起；代理对（emoji）也落在这里
        }
        return false;
    }

    // ── Helpers ──

    private static bool IsCompactionSummary(AgentRuntimeChatMessage message)
    {
        return message.Role == "user" &&
               !string.IsNullOrEmpty(message.Text) &&
               message.Text.AsSpan().TrimStart().StartsWith(SummaryTagOpen, StringComparison.Ordinal);
    }

    private static JsonElement CreateSummaryWireMessage(string content)
    {
        var json = $"{{\"role\":\"user\",\"content\":{JsonSerializer.Serialize(content, WorkerJsonHelper.GetTypeInfo<string>())}}}";
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    /// <summary>
    /// Builds the summary wire message with a stable id and meta.compactSummary so
    /// the chat window, the persistence snapshot and restore all reference the same
    /// artifact (contract: compression-contract.md §4.2).
    ///
    /// S-208（2026-10-20）：压缩时刻、用户消息时刻、那条消息的执行进度都以**结构化字段**
    /// 落进 meta，不让渲染端去解析正文里的快照块 —— 正文是发给模型的拼接结果，meta 才是
    /// 给人看的那层数据。渲染端沿用 <c>meta.summarizerFailed</c> 的既有模式读它们。
    /// </summary>
    internal static JsonElement CreateSummaryWireMessage(
        string id,
        string content,
        int messagesSummarized,
        bool recentMessagesPreserved,
        bool summarizerFailed,
        DateTimeOffset compactedAt,
        DateTimeOffset? latestUserSentAt,
        string? latestUserState)
    {
        var json = WorkerJsonHelper.BuildJsonString(w =>
        {
            w.WriteStartObject();
            w.WriteString("id", id);
            w.WriteString("role", "user");
            w.WriteString("content", content);
            w.WriteNumber("createdAt", compactedAt.ToUnixTimeMilliseconds());
            w.WritePropertyName("meta");
            w.WriteStartObject();
            w.WritePropertyName("compactSummary");
            w.WriteStartObject();
            w.WriteNumber("messagesSummarized", messagesSummarized);
            w.WriteBoolean("recentMessagesPreserved", recentMessagesPreserved);
            w.WriteNumber("compactedAt", compactedAt.ToUnixTimeMilliseconds());
            if (latestUserSentAt is { } sentAt)
            {
                w.WriteNumber("latestUserSentAt", sentAt.ToUnixTimeMilliseconds());
            }
            if (!string.IsNullOrEmpty(latestUserState))
            {
                w.WriteString("latestUserState", latestUserState);
            }
            if (summarizerFailed)
            {
                w.WriteBoolean("summarizerFailed", true);
            }
            w.WriteEndObject();
            w.WriteEndObject();
            w.WriteEndObject();
        });
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

}
