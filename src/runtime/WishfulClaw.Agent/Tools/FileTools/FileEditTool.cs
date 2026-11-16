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
public sealed partial class FileEditTool : IToolExecutor
{
    public string Name => "Edit";

    public string Description => "Edit a file by performing exact string replacement. Supports replacing all occurrences with replace_all=true. Line endings are matched tolerantly: a \\n in old_string matches a \\r\\n on disk, and only the replaced span's line ending is rewritten.";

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

        // T-334 第三刀：行号寻址是**并列的第二条路**（§4.2）。它自带互斥 / 强制 revision /
        // 越界三组校验，全在 LineRangeEdit 里；这里只负责先判走哪条、再把 revision 交给 CAS。
        var lineRange = LineRangeEdit.TryRead(input, out var rangeRequest, out var rangeError);
        if (rangeError is not null)
        {
            return new ToolResult(rangeError, true);
        }
        if (lineRange && string.IsNullOrEmpty(expectedRevision))
        {
            // TryRead 已保证非空；这里只是让编译器和读者都看见「行号路径必然带着 revision」。
            return new ToolResult("startLine addressing requires expectedRevision.", true);
        }

        // T-305 第二刀：`edits[]` 与老三参数是**两条互斥的路**，不能先按老路校验。
        // 这里必须先判走哪条 —— 之前 `old_string must be non-empty` 写在前面，
        // 结果任何 `edits[]` 调用都在进门处被拒，整条批量路径等于不存在（T-305 回归测试 #batch1 抓到的）。
        var batch = lineRange ? null : ReadEdits(input);

        // T-349：`edits[]` 与老三参数同时给出 = 语义歧义。静默只认 `edits[]` 会让模型以为
        // 另一处也改了（回执 success:true），实际一个字节没动 —— 与 `LineRangeEdit.TryRead`
        // 里那条「行号 × 内容寻址」的硬拒同一个道理：歧义比报错危险得多。
        if (batch is not null)
        {
            var legacy = new[] { "old_string", "new_string", "replace_all" }
                .Where(name => input.TryGetProperty(name, out _))
                .ToArray();
            if (legacy.Length > 0)
            {
                return new ToolResult(
                    $"edits[] cannot be combined with {string.Join("/", legacy)}. Nothing was written. " +
                    "Use one form per call: either edits[] (batch, disjoint changes in one go) or " +
                    "old_string/new_string (single change).",
                    true);
            }
        }
        if (!lineRange && batch is null)
        {
            if (oldString.Length == 0)
            {
                return new ToolResult("old_string must be non-empty", true);
            }
            // T-334：`old_string` 与 `new_string` 只差行尾（一个 LF、一个 CRLF）时，替换等于什么都没做。
            // 折叠后相同就当成同一个串拒掉 —— 否则会写回一份「看不出变化」的文件，让人以为改成功了。
            if (oldString == newString ||
                LineEndingAware.Fold(oldString, out _) == LineEndingAware.Fold(newString, out _))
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

                // T-334 第三刀：行号寻址。CAS 已经在这把锁里比对过 revision，
                // 所以这里的行号是「对着 actualRevision 那份内容」的，不会漂。
                if (lineRange)
                {
                    if (!LineRangeEdit.TryApply(content, rangeRequest, out var ranged, out var rangeApplyError))
                    {
                        // 零副作用：越界 / 倒序都在 TryApply 里挡住，磁盘一个字节都没动。
                        return new ToolResult(rangeApplyError!, true);
                    }

                    var rangeWrittenRevision = await WriteAndReadBackRevisionAsync(
                        path, ranged, context.CancellationToken);

                    if (!string.IsNullOrEmpty(context.RunId))
                    {
                        AgentChangeTools.RecordChange(
                            context.RunId,
                            context.SessionId,
                            path,
                            beforeExists: true,
                            beforeText: originalContent,
                            afterText: ranged);
                    }

                    // 判据 2 的文案侧：改完 revision 就作废，回执里给新的，下一刀必须用它。
                    return new ToolResult(
                        $"{{\"success\":true,\"path\":\"{EscapeJson(path)}\"," +
                        $"\"lines\":{{\"start\":{rangeRequest.StartLine},\"end\":{rangeRequest.EndLine}}}," +
                        $"\"revisionBefore\":\"{actualRevision}\"," +
                        $"\"revision\":\"{rangeWrittenRevision}\"{warning}}}");
                }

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

                    var applied = ApplyEdits(content, batch, out var applyError, out var batchStripped, out var batchLoose);
                    if (applyError is not null)
                    {
                        // 零副作用：原文件未被写过。
                        return new ToolResult(applyError, true);
                    }

                    var batchWrittenRevision = await WriteAndReadBackRevisionAsync(
                        path, applied, context.CancellationToken);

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
                        $"\"revision\":\"{batchWrittenRevision}\"" +
                        $"{(batchStripped ? ",\"strippedLineNumbers\":true" : string.Empty)}" +
                        $"{(batchLoose ? ",\"matchedIgnoringTrailingWhitespace\":true" : string.Empty)}{warning}}}");
                }

                // T-334 第二刀：匹配走「折叠视图」（`\r\n` 与 `\n` 视为等价），替换走**原始区间**。
                //
                // 旧做法是 `content.Replace("\r\n","\n")` 整篇折叠再整篇写回，末尾再
                // `updated.Replace("\n","\r\n")` 把整篇拉平 —— 混合行尾文件改一行、整篇飘红；
                // newText 自带 `\r\n` 时还会被补成 `\r\r\n`。
                // 现在只动被选中的那一段字节：原文其余部分一个字节都不变，
                // newText 只按**这一段自己的**行尾补（`LineEndingAware.StyleOfSpan`）。
                var foldedContent = LineEndingAware.Fold(content, out var foldToRaw);
                var foldedOld = LineEndingAware.Fold(oldString, out _);

                var occurrences = CountOccurrences(foldedContent, foldedOld);

                // T-335：原样找不到时，再试一次「剥掉每行的『行号 + Tab』前缀」。
                //
                // 模型唯一的文本来源是 Read 的输出，而那段输出天生带 `     3\t` 前缀（§一实测）。
                // 先原样匹配、再剥前缀，正常调用**零行为变化**（走不到这一步就返回了）。
                // 只剥 oldText、绝不剥文件内容；只有全部行都带前缀才剥（见 LineNumberPrefix）。
                var strippedLineNumbers = false;
                if (occurrences == 0)
                {
                    foreach (var candidate in LineNumberPrefix.Candidates(oldString))
                    {
                        var foldedCandidate = LineEndingAware.Fold(candidate.Text, out _);
                        var candidateOccurrences = CountOccurrences(foldedContent, foldedCandidate);
                        if (candidateOccurrences > 0)
                        {
                            // 命中了才换用它 —— 否则保持「找不到」，别让剥前缀改变失败语义。
                            oldString = candidate.Text;
                            foldedOld = foldedCandidate;
                            occurrences = candidateOccurrences;
                            strippedLineNumbers = true;
                            break;
                        }
                    }
                }

                if (occurrences == 0)
                {
                    // T-344：只差行尾空白也算命中。与 `edits` 数组那条走同一套判断，
                    // 两边报错文案也要一致（T-335 的判据 7 就是这个意思）。
                    var looseMatch = TrailingSpaceMatch.FindUnique(foldedContent, oldString, newString, out var looseCandidates);
                    if (looseMatch is null && looseCandidates > 1)
                    {
                        return new ToolResult(
                            "String to replace only matches if trailing whitespace is ignored, and then it is not unique. " +
                            $"Provide more surrounding context.\nString: {oldString}",
                            true);
                    }

                    if (looseMatch is { } loose)
                    {
                        if (replaceAll)
                        {
                            // 与精确匹配那条保持同一个语义：能改好几处时别静默只改一处。
                            return new ToolResult(
                                "String to replace only matches if trailing whitespace is ignored, so replace_all " +
                                $"cannot be resolved safely. Provide more surrounding context.\nString: {oldString}",
                                true);
                        }

                        var (looseIndex, looseLength) = LineEndingAware.ToRawSpan(
                            foldToRaw, loose.FoldIndex, loose.FoldLength);
                        var looseStyled = LineEndingAware.ApplyStyle(
                            loose.Replacement,
                            LineEndingAware.StyleOfSpan(content, looseIndex, looseLength));
                        var looseUpdated = content
                            .Remove(looseIndex, looseLength)
                            .Insert(looseIndex, looseStyled);

                        var looseWrittenRevision = await WriteAndReadBackRevisionAsync(
                            path, looseUpdated, context.CancellationToken);

                        if (!string.IsNullOrEmpty(context.RunId))
                        {
                            AgentChangeTools.RecordChange(
                                context.RunId,
                                context.SessionId,
                                path,
                                beforeExists: true,
                                beforeText: originalContent,
                                afterText: looseUpdated);
                        }

                        return new ToolResult(
                            $"{{\"success\":true,\"path\":\"{EscapeJson(path)}\",\"replaceAll\":false," +
                            $"\"matchedIgnoringTrailingWhitespace\":true," +
                            $"\"revisionBefore\":\"{actualRevision}\"," +
                            $"\"revision\":\"{looseWrittenRevision}\"{warning}}}");
                    }

                    // T-335：报错文案要能自诊 —— 点明「别带行号和 Tab」，并给出最接近的一行。
                    return new ToolResult(
                        $"String to replace not found in file.\n{LineNumberPrefix.DescribeMiss(foldedContent, oldString)}\nString: {oldString}",
                        true);
                }
                if (!replaceAll && occurrences > 1)
                {
                    return new ToolResult(
                        $"Found {occurrences} matches of the string to replace, but replace_all is false. " +
                        $"To replace all occurrences, set replace_all to true. To replace only one occurrence, provide more surrounding context.\nString: {oldString}",
                        true);
                }

                var updated = ReplaceFolded(content, foldedContent, foldToRaw, foldedOld, newString, replaceAll);

                var singleWrittenRevision = await WriteAndReadBackRevisionAsync(
                    path, updated, context.CancellationToken);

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

                return new ToolResult(
                    $"{{\"success\":true,\"path\":\"{EscapeJson(path)}\",\"replaceAll\":{replaceAll.ToString().ToLowerInvariant()}," +
                    $"\"revisionBefore\":\"{actualRevision}\"," +
                    $"\"revision\":\"{singleWrittenRevision}\"" +
                    $"{(strippedLineNumbers ? ",\"strippedLineNumbers\":true" : string.Empty)}{warning}}}");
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
}
