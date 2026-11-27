/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Agent;

namespace WishfulClaw.Agent.Modules.Extensions;

/// <summary>
/// Executor for extension tools called by the agent runtime.
/// Handles both HTTP tools (delegated to ExtensionHttpToolExecutor) and JS tools
/// (delegated to the main process via reverse-request).
/// Ported from WishfulClaw AgentRuntimeExtensionExecutor, adapted for wishful-claw.
///
/// T-419：仓里曾有两份同名类（本文件与 `WishfulClaw.Agent/AgentRuntimeExtensionExecutor.cs`）。
/// 两个调用点都写在 `namespace WishfulClaw.Agent` 且没有 `using ...Modules.Extensions`，
/// C# 先解析同命名空间 ⇒ **实际生效的一直是那份 79 行简化版**，本文件里
/// 「manifest 未命中就去问宿主 `extension-js/list-tools`」的分支从没执行过（T-414 的成果没上线）。
/// 简化版已删，只留这一份；`context` 从 `WorkerRequestContext` 放宽到 `IWorkerRequestContext`
/// （`AgentRuntimeReverseRequests.RequestAsync` 收的就是它，收窄类型正是旧版能编译、这份不能的原因）。
/// </summary>
public static class AgentRuntimeExtensionExecutor
{
    private const string ExtensionToolPrefix = "extension__";
    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static bool IsExtensionTool(string toolName)
    {
        return toolName.StartsWith(ExtensionToolPrefix, StringComparison.Ordinal);
    }

    public static async Task<string> ExecuteAsync(
        AgentRuntimeNativeToolCall call,
        IWorkerRequestContext context,
        string? workingFolder,
        CancellationToken cancellationToken)
    {
        var parsed = ParseToolName(call.Name);
        if (parsed is null)
        {
            return EncodeError($"Invalid extension tool name: {call.Name}");
        }

        try
        {
            var extension = ExtensionManifestStore.FindExtensionOrThrow(parsed.Value.ExtensionId);
            if (!extension.Enabled)
            {
                return EncodeError($"Extension \"{parsed.Value.ExtensionId}\" is disabled");
            }

            var tool = extension.Manifest.Tools.FirstOrDefault(item =>
                string.Equals(item.Name, parsed.Value.ToolName, StringComparison.Ordinal));
            if (tool is null)
            {
                // manifest 未命中**不等于工具不存在**：dsh（Cordis）插件的工具是运行时
                // 注册的，manifest 里根本没条目（`dsh-fs` 的 `read`/`write`/`edit` 就是这样，
                // 见 T-414）。所以去问宿主那本真账（`extension-js/list-tools`）：
                // 账上有就转发给它自己执行，账上没有才报「不存在」。
                var isRuntimeTool = await IsRuntimeToolAsync(
                    parsed.Value.ExtensionId,
                    parsed.Value.ToolName,
                    context,
                    cancellationToken);
                if (!isRuntimeTool)
                {
                    return EncodeError(
                        $"Tool \"{parsed.Value.ToolName}\" not found in extension \"{parsed.Value.ExtensionId}\"");
                }

                return await ExecuteJavaScriptToolAsync(
                    parsed.Value.ExtensionId,
                    parsed.Value.ToolName,
                    call.Input,
                    context,
                    workingFolder,
                    cancellationToken);
            }

            if (tool.Kind == "js")
            {
                return await ExecuteJavaScriptToolAsync(
                    parsed.Value.ExtensionId,
                    parsed.Value.ToolName,
                    call.Input,
                    context,
                    workingFolder,
                    cancellationToken);
            }

            var response = await ExtensionHttpToolExecutor.ExecuteAsync(
                parsed.Value.ExtensionId,
                parsed.Value.ToolName,
                call.Input,
                cancellationToken);
            if (!response.Success)
            {
                return EncodeError(response.Error ?? "Extension tool failed");
            }

            return response.Content ?? string.Empty;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return EncodeError(ex.Message);
        }
    }

    private static async Task<string> ExecuteJavaScriptToolAsync(
        string extensionId,
        string toolName,
        JsonElement input,
        IWorkerRequestContext context,
        string? workingFolder,
        CancellationToken cancellationToken)
    {
        var response = await AgentRuntimeReverseRequests.RequestAsync(
            context,
            "extension:execute-js-tool",
            CreateJavaScriptToolRequest(extensionId, toolName, input, workingFolder),
            cancellationToken);

        var success = response.ValueKind == JsonValueKind.Object &&
            response.TryGetProperty("success", out var successElement) &&
            successElement.ValueKind == JsonValueKind.True;
        if (!success)
        {
            var error = JsonHelpers.GetString(response, "error") ?? "Extension JavaScript tool failed";
            return EncodeError(error);
        }

        return JsonHelpers.GetString(response, "content") ?? string.Empty;
    }

    /// <summary>
    /// 问宿主「这条工具是不是你运行时注册的」（`extension-js/list-tools`，带 extensionId 只查一个）。
    ///
    /// 只用于 manifest 未命中的情况：http 类扩展的工具 manifest 里一定有，走不到这里；
    /// 走得到的都是 dsh 那种「工具列表由插件代码在 apply 里决定」的扩展。
    /// 查询本身失败（反向请求挂了）一律返回 false —— 让调用方报原来那句 not found，
    /// 不拿「宿主没答」冒充「工具存在」。
    /// </summary>
    private static async Task<bool> IsRuntimeToolAsync(
        string extensionId,
        string toolName,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        try
        {
            var request = new JsonObject { ["extensionId"] = extensionId };
            JsonElement payload;
            using (var document = JsonDocument.Parse(request.ToJsonString()))
            {
                payload = document.RootElement.Clone();
            }

            var response = await AgentRuntimeReverseRequests.RequestAsync(
                context,
                "extension-js/list-tools",
                payload,
                cancellationToken);
            if (response.ValueKind != JsonValueKind.Object
                || !response.TryGetProperty("tools", out var tools)
                || tools.ValueKind != JsonValueKind.Array)
            {
                return false;
            }

            foreach (var item in tools.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                if (!string.Equals(
                        JsonHelpers.GetString(item, "extensionId"),
                        extensionId,
                        StringComparison.Ordinal))
                {
                    continue;
                }

                if (string.Equals(
                        JsonHelpers.GetString(item, "name"),
                        toolName,
                        StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return false;
        }

        return false;
    }

    /// <summary>
    /// 请求体里的 `cwd` 是**会话工作目录**，不是宿主进程的 cwd（T-419）。
    ///
    /// 下游三跳都已就位：handler 的 `readString(record,'cwd','workingDirectory','workingFolder')`、
    /// `callTool(..., cwd)`、`createExec(cwd)` 会把它写进 `agent.session.header.cwd`；
    /// `dsh-tool-fs` 的 `sessionCwd()` 靠它解析相对路径。缺了它相对路径实测报
    /// `Cannot read properties of undefined (reading 'cwd')`，绝对路径却能过 —— 所以此前一直没露。
    /// </summary>
    private static JsonElement CreateJavaScriptToolRequest(
        string extensionId,
        string toolName,
        JsonElement input,
        string? workingFolder)
    {
        var request = new JsonObject
        {
            ["extensionId"] = extensionId,
            ["toolName"] = toolName,
            ["input"] = JsonNode.Parse(input.GetRawText()) ?? new JsonObject()
        };

        if (!string.IsNullOrWhiteSpace(workingFolder))
        {
            request["cwd"] = workingFolder;
        }

        using var document = JsonDocument.Parse(request.ToJsonString());
        return document.RootElement.Clone();
    }

    private static ExtensionToolName? ParseToolName(string toolName)
    {
        if (!toolName.StartsWith(ExtensionToolPrefix, StringComparison.Ordinal))
        {
            return null;
        }

        var rest = toolName[ExtensionToolPrefix.Length..];
        var separatorIndex = rest.IndexOf("__", StringComparison.Ordinal);
        if (separatorIndex <= 0 || separatorIndex + 2 >= rest.Length)
        {
            return null;
        }

        var extensionId = rest[..separatorIndex];
        var tool = rest[(separatorIndex + 2)..];
        return string.IsNullOrWhiteSpace(extensionId) || string.IsNullOrWhiteSpace(tool)
            ? null
            : new ExtensionToolName(extensionId, tool);
    }

    private static string EncodeError(string message)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, WriterOptions))
        {
            writer.WriteStartObject();
            writer.WriteString("error", message);
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(stream.ToArray());
    }

    private readonly record struct ExtensionToolName(string ExtensionId, string ToolName);
}
