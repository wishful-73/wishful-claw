using System;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using WishfulClaw.Core.Tools;
using WishfulClaw.Agent.Tools.AgentChanges;

namespace WishfulClaw.Agent.Tools.FileTools;

using static WishfulClaw.Agent.Tools.ToolHelpers;

/// <summary>
/// Edit a file by finding and replacing text.
/// Adapted from WishfulClaw AgentRuntimeNativeToolExecutor.EditAsync.
/// </summary>
public sealed class FileEditTool : IToolExecutor
{
    public string Name => "Edit";

    public string Description => "Edit a file by performing exact string replacement. Supports replacing all occurrences with replace_all=true.";

    public string[]? VisibleScopes => ToolVisibilityScopes.WorkRunsOnly;

    public bool IsCore => true;

    public JsonElement InputSchema => FileReadTool.EditSchema;

    public async Task<ToolResult> ExecuteAsync(JsonElement input, ToolExecutionContext context)
    {
        var path = ResolveFilePath(input, context);
        var oldString = GetString(input, "old_string") ?? string.Empty;
        var newString = GetString(input, "new_string") ?? string.Empty;
        var replaceAll = GetBool(input, "replace_all", false);
        // T-305 第一刀：CAS。给了就校验，没给则降级为老行为并回一条警告（裁定 §4.5.2）。
        var expectedRevision = GetString(input, "expectedRevision");

        if (string.IsNullOrWhiteSpace(path))
        {
            return new ToolResult("Edit requires a non-empty file_path", true);
        }

        // T-305 第二刀：`edits[]` 与老三参数是**两条互斥的路**，不能先按老路校验。
        // 这里必须先判走哪条 —— 之前 `old_string must be non-empty` 写在前面，
        // 结果任何 `edits[]` 调用都在进门处被拒，整条批量路径等于不存在（T-305 回归测试 #batch1 抓到的）。
        var batch = ReadEdits(input);
        if (batch is null)
        {
            if (oldString.Length == 0)
            {
                return new ToolResult("old_string must be non-empty", true);
            }
            if (oldString == newString)
            {
                return new ToolResult("new_string must be different from old_string", true);
            }
        }
        if (!File.Exists(path))
        {
            return new ToolResult($"File not found: {path}", true);
        }

        try
        {
            // 读 → 改 → 写整段进同一把路径锁（S-219）。只锁写入挡不住丢更新：
            // 两个并发 Edit 会各自读到同一份旧内容，再串行整文件覆盖，后写胜出、先写静默消失。
            return await WithWriteGateAsync(path, async () =>
            {
                var originalContent = await File.ReadAllTextAsync(path, Encoding.UTF8, context.CancellationToken);

                // T-305 第一刀：CAS。必须在锁内、读之后立刻比对 —— 锁只挡本进程并发，
                // 挡不住外部编辑器 / 另一个 worker / git checkout（§2.3 第 1 条）。
                // 陈旧时**零副作用**返回：一条都不写，磁盘保持外部进程改完的样子。
                var actualRevision = FileReadTool.ComputeRevision(
                    await File.ReadAllBytesAsync(path, context.CancellationToken));
                var warning = string.Empty;
                if (!string.IsNullOrEmpty(expectedRevision))
                {
                    if (!string.Equals(expectedRevision.Trim(), actualRevision, StringComparison.OrdinalIgnoreCase))
                    {
                        return new ToolResult(
                            $"{{\"success\":false,\"error\":\"REVISION_CONFLICT\",\"path\":\"{EscapeJson(path)}\"," +
                            $"\"expectedRevision\":\"{EscapeJson(expectedRevision)}\",\"revision\":\"{actualRevision}\"," +
                            $"\"message\":\"The file changed since you read it. Nothing was written. Read it again and retry with the new revision.\"}}",
                            true,
                            "REVISION_CONFLICT");
                    }
                }
                else
                {
                    warning = ",\"warning\":\"WARNING_NO_REVISION\"";
                }

                var content = originalContent;

                // T-305 第二刀：edits[] —— 一次调用多处改动，**原子**应用。
                // 任何一条不满足（不存在 / 不唯一 / 重叠）⇒ 整单拒绝，磁盘一个字节都不动。
                // 老的三参数（old_string/new_string/replace_all）保留为单条 edit 的语法糖（A-3）。
                if (batch is not null)
                {
                    if (batch.Count == 0)
                    {
                        return new ToolResult("edits must contain at least one edit", true);
                    }
                    if (batch.Count > MaxEditsPerCall)
                    {
                        return new ToolResult(
                            $"edits may contain at most {MaxEditsPerCall} entries, got {batch.Count}. Split the change into several calls.",
                            true);
                    }

                    var applied = ApplyEdits(content, batch, out var applyError);
                    if (applyError is not null)
                    {
                        // 零副作用：原文件未被写过。
                        return new ToolResult(applyError, true);
                    }

                    await WriteWithSharingRetryAsync(path, applied, context.CancellationToken);

                    if (!string.IsNullOrEmpty(context.RunId))
                    {
                        AgentChangeTools.RecordChange(
                            context.RunId,
                            context.SessionId,
                            path,
                            beforeExists: true,
                            beforeText: originalContent,
                            afterText: applied);
                    }

                    return new ToolResult(
                        $"{{\"success\":true,\"path\":\"{EscapeJson(path)}\",\"changed\":{batch.Count}," +
                        $"\"revisionBefore\":\"{actualRevision}\"," +
                        $"\"revision\":\"{FileReadTool.ComputeRevision(Encoding.UTF8.GetBytes(applied))}\"{warning}}}");
                }

                // Normalize line endings for matching
                var normalizedOld = oldString.Replace("\r\n", "\n").Replace('\r', '\n');
                var normalizedContent = content.Replace("\r\n", "\n").Replace('\r', '\n');

                var occurrences = CountOccurrences(normalizedContent, normalizedOld);
                if (occurrences == 0)
                {
                    return new ToolResult($"String to replace not found in file.\nString: {oldString}", true);
                }
                if (!replaceAll && occurrences > 1)
                {
                    return new ToolResult(
                        $"Found {occurrences} matches of the string to replace, but replace_all is false. " +
                        $"To replace all occurrences, set replace_all to true. To replace only one occurrence, provide more surrounding context.\nString: {oldString}",
                        true);
                }

                var updated = replaceAll
                    ? normalizedContent.Replace(normalizedOld, newString, StringComparison.Ordinal)
                    : ReplaceFirst(normalizedContent, normalizedOld, newString);

                // Preserve original line ending style
                if (content.Contains("\r\n"))
                {
                    updated = updated.Replace("\n", "\r\n");
                }

                await WriteWithSharingRetryAsync(path, updated, context.CancellationToken);

                // Record change for tracking/rollback
                if (!string.IsNullOrEmpty(context.RunId))
                {
                    AgentChangeTools.RecordChange(
                        context.RunId,
                        context.SessionId,
                        path,
                        beforeExists: true,
                        beforeText: originalContent,
                        afterText: updated);
                }

                return new ToolResult($"{{\"success\":true,\"path\":\"{EscapeJson(path)}\",\"replaceAll\":{replaceAll.ToString().ToLowerInvariant()},\"revisionBefore\":\"{actualRevision}\",\"revision\":\"{FileReadTool.ComputeRevision(Encoding.UTF8.GetBytes(updated))}\"{warning}}}");
            }, context.CancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return new ToolResult($"Failed to edit file: {ex.Message}", true, ex.Message);
        }
    }

    /// <summary>
    /// T-305 裁定 3：一次调用最多 100 条（与 dsh-ops 对齐）。
    /// 上限的意义是防止一次改太大不好回滚，不是图省事。
    /// </summary>
    private const int MaxEditsPerCall = 100;

    /// <summary>
    /// 读 `edits[]`。没给这个字段就返回 null，调用方退回老的三参数路径（A-3 兼容层）。
    /// </summary>
    private static List<(string Old, string New)>? ReadEdits(JsonElement input)
    {
        if (!input.TryGetProperty("edits", out var edits) || edits.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var list = new List<(string, string)>();
        foreach (var edit in edits.EnumerateArray())
        {
            var oldText = edit.TryGetProperty("oldText", out var o) && o.ValueKind == JsonValueKind.String
                ? o.GetString() ?? string.Empty
                : string.Empty;
            var newText = edit.TryGetProperty("newText", out var n) && n.ValueKind == JsonValueKind.String
                ? n.GetString() ?? string.Empty
                : string.Empty;
            list.Add((oldText, newText));
        }
        return list;
    }

    /// <summary>
    /// 原子应用一批 edits。任何一条不合格就返回错误串、**一个字都不改**。
    ///
    /// 行尾处理是本单最容易写错的地方（§2.5）：老实现把整份文本 `\n` → `\r\n`，
    /// 混合行尾的文件会被整体拉平，`newText` 自带 `\r\n` 时还会变成 `\r\r\n`。
    /// 这里的做法是**只替换被选中的那一段字节**：原文的其余部分原样保留，
    /// newText 原样插入、不做任何行尾归一化。
    /// </summary>
    private static string ApplyEdits(string original, List<(string Old, string New)> edits, out string? error)
    {
        error = null;

        // 先整体校验，再动手 —— 校验和替换分成两趟，保证"要么全成，要么全不动"。
        var located = new List<(int Index, int Length, string New)>(edits.Count);
        foreach (var (oldText, newText) in edits)
        {
            if (oldText.Length == 0)
            {
                error = "Each edit requires a non-empty oldText";
                return original;
            }
            if (oldText == newText)
            {
                error = "newText must differ from oldText";
                return original;
            }

            var occurrences = CountOccurrences(original, oldText);
            if (occurrences == 0)
            {
                error = $"oldText not found in file.\noldText: {oldText}";
                return original;
            }
            if (occurrences > 1)
            {
                error = $"oldText occurs {occurrences} times; each edit must match exactly once.\noldText: {oldText}";
                return original;
            }

            located.Add((original.IndexOf(oldText, StringComparison.Ordinal), oldText.Length, newText));
        }

        // 重叠检测：两段被替换的区间相交 ⇒ 拒绝。否则先后顺序会影响结果。
        var ordered = located.OrderBy(e => e.Index).ToList();
        for (var i = 1; i < ordered.Count; i++)
        {
            if (ordered[i].Index < ordered[i - 1].Index + ordered[i - 1].Length)
            {
                error = "Edits overlap; split them or widen the context so they do not intersect.";
                return original;
            }
        }

        // 从后往前拼，避免前面的替换让后面的下标失效。
        var builder = new StringBuilder(original);
        for (var i = ordered.Count - 1; i >= 0; i--)
        {
            var (index, length, replacement) = ordered[i];
            builder.Remove(index, length);
            builder.Insert(index, replacement);
        }
        return builder.ToString();
    }

    private static int CountOccurrences(string haystack, string needle)
    {
        var count = 0;
        var index = 0;
        while ((index = haystack.IndexOf(needle, index, StringComparison.Ordinal)) != -1)
        {
            count++;
            index += needle.Length;
        }
        return count;
    }

    private static string ReplaceFirst(string text, string search, string replace)
    {
        var index = text.IndexOf(search, StringComparison.Ordinal);
        return index < 0 ? text : text.Remove(index, search.Length).Insert(index, replace);
    }

    private static string EscapeJson(string s)
    {
        return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
    }
}
