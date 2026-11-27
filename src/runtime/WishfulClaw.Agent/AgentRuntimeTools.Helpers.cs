// 日志与异常脱敏助手。从 AgentRuntimeTools.cs 拆出来的。
//
// 拆的理由：这五个方法是**纯函数**（输入 → 输出，不碰任何静态状态），
// 而且脱敏规则（Bearer / api_key / token 三条正则）本身是一份独立判据，
// 将来加一种凭据形态只改这个文件。
using System.Text.Json;

namespace WishfulClaw.Agent;

public static partial class AgentRuntimeTools
{
    // ── Helpers ──

    private static string NormalizeRunId(string? runId)
    {
        var trimmed = runId?.Trim();
        if (!string.IsNullOrEmpty(trimmed))
        {
            return trimmed;
        }

        var next = Interlocked.Increment(ref _generatedRunId);
        return $"wc-agent-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{next}";
    }

    private static int CountArray(JsonElement element, string propertyName)
    {
        if (element.ValueKind != JsonValueKind.Object ||
            !element.TryGetProperty(propertyName, out var property) ||
            property.ValueKind != JsonValueKind.Array)
        {
            return 0;
        }
        return property.GetArrayLength();
    }

    private static string FormatLogValue(string? value)
    {
        return string.IsNullOrEmpty(value) ? "<empty>" : value;
    }

    private static string FormatExceptionSummary(Exception exception)
    {
        const int maxDepth = 4;
        const int maxSummaryLength = 1_500;
        var parts = new List<string>(maxDepth);
        Exception? current = exception;
        var depth = 0;

        while (current is not null && depth < maxDepth)
        {
            var message = SanitizeExceptionMessage(current.Message);
            parts.Add($"{current.GetType().Name}: {message}");
            current = current.InnerException;
            depth++;
        }

        if (current is not null)
        {
            parts.Add("...");
        }

        var summary = string.Join(" -> ", parts);
        return summary.Length <= maxSummaryLength
            ? summary
            : summary[..maxSummaryLength] + "...";
    }

    private static string SanitizeExceptionMessage(string? message)
    {
        if (string.IsNullOrWhiteSpace(message))
        {
            return "<no message>";
        }

        var sanitized = string.Join(' ', message.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        sanitized = System.Text.RegularExpressions.Regex.Replace(
            sanitized,
            "(?i)(Bearer\\s+)[^\\s,;]+",
            "$1<redacted>");
        sanitized = System.Text.RegularExpressions.Regex.Replace(
            sanitized,
            "(?i)([?&](?:api[_-]?key|access[_-]?token|token|key)=)[^&\\s]+",
            "$1<redacted>");
        sanitized = System.Text.RegularExpressions.Regex.Replace(
            sanitized,
            "(?i)([\\\"']?(?:api[_-]?key|access[_-]?token|token|secret)[\\\"']?\\s*[:=]\\s*[\\\"']?)[^\\\"'&,\\s}]+",
            "$1<redacted>");
        return sanitized;
    }
}
