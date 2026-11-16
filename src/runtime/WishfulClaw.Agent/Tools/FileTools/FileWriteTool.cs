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
/// Write content to a file. Creates the file if it doesn't exist, overwrites if it does.
/// Adapted from WishfulClaw AgentRuntimeNativeToolExecutor.WriteAsync.
/// Records file changes for AgentChanges tracking.
/// </summary>
public sealed class FileWriteTool : IToolExecutor
{
    public string Name => "Write";

    public string Description => "Write content to a file. Creates parent directories if needed. Overwrites existing content. When overwriting an existing file, prefer reading it first and passing the reported revision as expectedRevision — an overwrite without a revision cannot detect concurrent changes.";

    public string[]? VisibleScopes => ToolVisibilityScopes.WorkRunsOnly;

    public bool IsCore => true;

    public JsonElement InputSchema => FileReadTool.WriteSchema;

    public async Task<ToolResult> ExecuteAsync(JsonElement input, ToolExecutionContext context)
    {
        var path = ResolveFilePath(input, context);
        var content = GetString(input, "content");
        // T-305 裁定 5：Write 的 expectedRevision 是**选填** —— 传了就校验，不传就无条件覆盖。
        // 必填会逼模型为每个新建文件先 Read 一次，白烧一轮；但选了不传就必须在描述里说清
        // 「不传就检测不到并发冲突」，所以 Description 同步改成了诚实版本。
        var expectedRevision = GetString(input, "expectedRevision");

        if (string.IsNullOrWhiteSpace(path))
        {
            return new ToolResult("Write requires a non-empty file_path", true);
        }
        if (content is null)
        {
            return new ToolResult("Write requires a content string", true);
        }

        try
        {
            var directory = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(directory))
            {
                Directory.CreateDirectory(directory);
            }

            // Capture before state for change tracking
            var existed = File.Exists(path);
            string? beforeText = null;
            string? actualRevision = null;
            if (existed)
            {
                try
                {
                    beforeText = await File.ReadAllTextAsync(path, Encoding.UTF8, context.CancellationToken);
                    actualRevision = FileReadTool.ComputeRevision(
                        await File.ReadAllBytesAsync(path, context.CancellationToken));
                }
                catch { /* file may be locked or binary */ }
            }

            // T-305：给了 revision 就校验。陈旧 ⇒ 零副作用，一个字节都不写。
            // 文件不存在时，"传了 revision"说明模型以为它在 —— 同样按冲突处理，
            // 免得把一次本该失败的覆盖变成静默新建。
            if (!string.IsNullOrEmpty(expectedRevision))
            {
                var mismatch = actualRevision is null ||
                    !string.Equals(expectedRevision.Trim(), actualRevision, StringComparison.OrdinalIgnoreCase);
                if (mismatch)
                {
                    return new ToolResult(
                        $"{{\"success\":false,\"error\":\"REVISION_CONFLICT\",\"path\":\"{EscapeJson(path)}\"," +
                        $"\"expectedRevision\":\"{EscapeJson(expectedRevision)}\"," +
                        $"\"revision\":{(actualRevision is null ? "null" : $"\"{actualRevision}\"")}," +
                        $"\"message\":\"The file changed or disappeared since you read it. Nothing was written. Read it again and retry with the new revision.\"}}",
                        true,
                        "REVISION_CONFLICT");
                }
            }

            await WriteAndFlushAsync(path, content, context.CancellationToken);

            // T-347：写完回读一次，把新 revision 一并报回去 —— 否则模型要再 Read 一次
            // 才能拿它改下一处，而 Read 的整文件流式枚举比这一趟回读贵得多。
            var writtenRevision = await ReadBackRevisionAsync(path, context.CancellationToken);

            // Record change for tracking/rollback
            if (!string.IsNullOrEmpty(context.RunId))
            {
                AgentChangeTools.RecordChange(
                    context.RunId,
                    context.SessionId,
                    path,
                    existed,
                    beforeText,
                    content);
            }

            return new ToolResult($"{{\"success\":true,\"path\":\"{EscapeJson(path)}\",\"op\":\"{(existed ? "modify" : "create")}\",\"revision\":\"{writtenRevision}\"}}");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return new ToolResult($"Failed to write file: {ex.Message}", true, ex.Message);
        }
    }
}
