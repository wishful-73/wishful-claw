using System.Text.Json;
using WishfulClaw.Agent.Modules.Extensions;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

/// <summary>
/// Unified capability executor — handles use_capability tool calls.
///
/// Actions:
///   list    — returns all available MCP servers, their tools, Skills, and proxied built-in tools
///   inspect — returns the input schema for a specific capability
///   call    — executes an MCP tool, Skill, or built-in tool by capability_id
///
/// Capability ID formats:
///   mcp-server:name      — MCP server (inspect only)
///   mcp-tool:server/tool — MCP tool (inspect, call)
///   skill:name           — Skill (inspect, call)
///   builtin:ToolName     — Built-in Worker tool in a proxied category (inspect, call)
///
/// Inspired by Reasonix's UseCapabilityTool.
/// </summary>
internal static partial class AgentRuntimeUseCapabilityExecutor
{
    private const string ToolName = "use_capability";

    // Proxy-only category membership used to live in a hand-kept set here; iter-28 replaced it
    // with the tool's own IsCore declaration (AgentRuntimeUseCapabilityDiscovery): every
    // registered non-core tool is proxy-reachable, core tools are injected directly.

    public static bool IsUseCapabilityTool(string toolName)
    {
        return string.Equals(toolName, ToolName, StringComparison.Ordinal);
    }

    /// <summary>
    /// Resolves the display identity of a proxied call: the real tool name and
    /// its arguments. Returns null when the capability_id cannot be resolved —
    /// callers keep showing "use_capability" in that case so errors stay visible.
    /// </summary>
    public static (string Name, JsonElement Input)? ResolveProxyDisplay(
        string? capabilityId, JsonElement input)
    {
        if (string.IsNullOrWhiteSpace(capabilityId))
        {
            return null;
        }

        // builtin:ToolName → ToolName with arguments as-is
        if (capabilityId.StartsWith("builtin:", StringComparison.Ordinal))
        {
            var toolName = capabilityId["builtin:".Length..];
            var args = input.TryGetProperty("arguments", out var a) && a.ValueKind == JsonValueKind.Object
                ? a
                : AgentRuntimeProviderSupport.CreateEmptyObjectElement();
            return (toolName, args);
        }

        // skill:name → Skill tool with SkillName input
        if (capabilityId.StartsWith("skill:", StringComparison.Ordinal))
        {
            var skillName = capabilityId["skill:".Length..];
            return ("Skill", WorkerJsonHelper.BuildJsonElement(w =>
            {
                w.WriteStartObject();
                w.WriteString("SkillName", skillName);
                w.WriteEndObject();
            }));
        }

        // mcp-tool:server/tool → mcp__server__tool (matches renderer's isMcpTool)
        if (capabilityId.StartsWith("mcp-tool:", StringComparison.Ordinal))
        {
            var (serverId, toolName) = ParseMcpToolIdStatic(capabilityId);
            if (serverId is not null)
            {
                return ($"mcp__{serverId}__{toolName}",
                    input.TryGetProperty("arguments", out var ma) && ma.ValueKind == JsonValueKind.Object
                        ? ma
                        : AgentRuntimeProviderSupport.CreateEmptyObjectElement());
            }
        }

        // extension-tool:extensionId/tool → extension__extensionId__tool
        // （与 `AgentRuntimeExtensionExecutor.ParseToolName` 的解析约定一致）
        if (capabilityId.StartsWith("extension-tool:", StringComparison.Ordinal))
        {
            var (extensionId, toolName) = ParseExtensionToolId(capabilityId);
            if (extensionId is not null)
            {
                return ($"extension__{extensionId}__{toolName}",
                    input.TryGetProperty("arguments", out var ea) && ea.ValueKind == JsonValueKind.Object
                        ? ea
                        : AgentRuntimeProviderSupport.CreateEmptyObjectElement());
            }
        }

        return null;
    }

    /// <summary>
    /// 解析 `extension-tool:extensionId/toolName`。
    ///
    /// 用第一个 `/` 切就够：扩展 id 的正则本来就不允许 `/`（`ExtensionManifestNormalizer`
    /// 只放行小写字母、数字、`_`、`-`），而工具名同样不允许它们之外的字符。
    /// </summary>
    private static (string? ExtensionId, string ToolName) ParseExtensionToolId(string capabilityId)
    {
        var rest = capabilityId["extension-tool:".Length..];
        var slashIndex = rest.IndexOf('/');
        if (slashIndex <= 0 || slashIndex + 1 >= rest.Length)
        {
            return (null, string.Empty);
        }
        return (rest[..slashIndex], rest[(slashIndex + 1)..]);
    }

    private static (string? ServerId, string ToolName) ParseMcpToolIdStatic(string capabilityId)
    {
        var rest = capabilityId["mcp-tool:".Length..];
        var slashIdx = rest.IndexOf('/');
        if (slashIdx <= 0 || slashIdx + 1 >= rest.Length)
        {
            return (null, string.Empty);
        }
        return (rest[..slashIdx], rest[(slashIdx + 1)..]);
    }

    public static async Task<string> ExecuteAsync(
        AgentRuntimeNativeToolCall call,
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        ToolRegistry? registry,
        string? workingFolder,
        string? projectId,
        string? sshConnectionId,
        CancellationToken cancellationToken)
    {
        var action = (JsonHelpers.GetString(call.Input, "action") ?? "list").Trim().ToLowerInvariant();
        var capabilityId = (JsonHelpers.GetString(call.Input, "capability_id") ?? string.Empty).Trim();
        var runContext = AgentRunContextPolicy.Resolve(state.Parameters);
        var sessionMode = AgentRunContextPolicy.ResolveAvailableMode(state.Parameters, runContext);
        var channelSession = AgentRunContextPolicy.IsChannelSession(state.Parameters);

        return action switch
        {
            "list" => await ListCapabilitiesAsync(call.Input, context, registry, runContext, sessionMode, channelSession, cancellationToken),
            "inspect" => await InspectCapabilityAsync(context, registry, runContext, sessionMode, channelSession, capabilityId, cancellationToken),
            "call" => await CallCapabilityAsync(call, state, context, registry, runContext, workingFolder, projectId, sshConnectionId, sessionMode, channelSession, capabilityId, cancellationToken),
            _ => EncodeError($"Unknown action: {action}. Use list, inspect, or call.")
        };
    }

    // ── list ──

    private static async Task<string> ListCapabilitiesAsync(
        JsonElement input,
        IWorkerRequestContext context,
        ToolRegistry? registry,
        AgentRunContext runContext,
        string? sessionMode,
        bool channelSession,
        CancellationToken cancellationToken)
    {
        try
        {
            // Ask renderer for MCP server/tool metadata
            var mcpResult = await AgentRuntimeReverseRequests.RequestAsync(
                context,
                "mcp:capability-list",
                CreateEmptyObject(),
                cancellationToken);

            return EncodeListResponse(mcpResult, registry, runContext, sessionMode, channelSession, ParseListOptions(input));
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return EncodeError($"Failed to list capabilities: {ex.Message}");
        }
    }

    // ── inspect ──

    private static async Task<string> InspectCapabilityAsync(
        IWorkerRequestContext context,
        ToolRegistry? registry,
        AgentRunContext runContext,
        string? sessionMode,
        bool channelSession,
        string capabilityId,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrEmpty(capabilityId))
        {
            return EncodeError("capability_id is required for action=inspect");
        }

        // MCP tool: mcp-tool:server/toolName
        if (capabilityId.StartsWith("mcp-tool:", StringComparison.Ordinal))
        {
            var (serverId, toolName) = ParseMcpToolId(capabilityId);
            if (serverId is null)
            {
                return EncodeError($"Invalid MCP tool capability_id: {capabilityId}");
            }

            try
            {
                var result = await AgentRuntimeReverseRequests.RequestAsync(
                    context,
                    "mcp:capability-inspect",
                    CreateInspectRequest(serverId, toolName),
                    cancellationToken);

                return EncodeInspectResponse(capabilityId, result);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return EncodeError($"Failed to inspect MCP tool: {ex.Message}");
            }
        }

        // MCP server: mcp-server:name
        if (capabilityId.StartsWith("mcp-server:", StringComparison.Ordinal))
        {
            var serverName = capabilityId["mcp-server:".Length..];
            try
            {
                var result = await AgentRuntimeReverseRequests.RequestAsync(
                    context,
                    "mcp:capability-list",
                    CreateEmptyObject(),
                    cancellationToken);

                var serverInfo = FindServer(result, serverName);
                if (serverInfo is null)
                {
                    return EncodeError($"MCP server not found: {serverName}");
                }
                return EncodeInspectResponse(capabilityId, serverInfo.Value);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return EncodeError($"Failed to inspect MCP server: {ex.Message}");
            }
        }

        // Skill: skill:name
        if (capabilityId.StartsWith("skill:", StringComparison.Ordinal))
        {
            var skillName = capabilityId["skill:".Length..];
            return EncodeSkillInspectResponse(skillName);
        }

        // dsh 插件工具: extension-tool:extensionId/toolName（T-297）
        //
        // schema 在 sidecar 里（插件由它加载），而 worker 只能走反向请求，
        // 所以这里宁愿多拉一次全部工具列表再按名过滤 —— 扩展工具数量是几个到几十个，
        // 比在壳里再开一条「按名取 schema」的通道便宜。
        if (capabilityId.StartsWith("extension-tool:", StringComparison.Ordinal))
        {
            var (extensionId, toolName) = ParseExtensionToolId(capabilityId);
            if (extensionId is null)
            {
                return EncodeError($"Invalid extension tool capability_id: {capabilityId}");
            }

            try
            {
                var result = await AgentRuntimeReverseRequests.RequestAsync(
                    context,
                    "extension:list-js-tools",
                    CreateEmptyObject(),
                    cancellationToken);

                var tool = FindExtensionTool(result, extensionId, toolName);
                if (tool is null)
                {
                    return EncodeError($"Extension tool not found: {capabilityId}");
                }
                return EncodeInspectResponse(capabilityId, tool.Value);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return EncodeError($"Failed to inspect extension tool: {ex.Message}");
            }
        }

        // Built-in tool: builtin:ToolName
        if (capabilityId.StartsWith("builtin:", StringComparison.Ordinal))
        {
            var toolName = capabilityId["builtin:".Length..];
            return EncodeBuiltinInspectResponse(registry, runContext, sessionMode, channelSession, toolName);
        }

        return EncodeError($"Unknown capability_id format: {capabilityId}");
    }

    // ── call ──

    private static async Task<string> CallCapabilityAsync(
        AgentRuntimeNativeToolCall call,
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        ToolRegistry? registry,
        AgentRunContext runContext,
        string? workingFolder,
        string? projectId,
        string? sshConnectionId,
        string? sessionMode,
        bool channelSession,
        string capabilityId,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrEmpty(capabilityId))
        {
            return EncodeError("capability_id is required for action=call");
        }

        // Extract arguments
        var arguments = call.Input.TryGetProperty("arguments", out var argsEl) && argsEl.ValueKind == JsonValueKind.Object
            ? argsEl
            : CreateEmptyObject();

        // MCP tool: mcp-tool:server/toolName → mcp__server__toolName
        if (capabilityId.StartsWith("mcp-tool:", StringComparison.Ordinal))
        {
            var (serverId, toolName) = ParseMcpToolId(capabilityId);
            if (serverId is null)
            {
                return EncodeError($"Invalid MCP tool capability_id: {capabilityId}");
            }

            var mcpToolCall = new AgentRuntimeNativeToolCall(
                call.Id,
                $"mcp__{serverId}__{toolName}",
                arguments);

            return await AgentRuntimeMcpExecutor.ExecuteAsync(mcpToolCall, context, cancellationToken);
        }

        // Skill: skill:name → Skill tool with SkillName
        if (capabilityId.StartsWith("skill:", StringComparison.Ordinal))
        {
            var skillName = capabilityId["skill:".Length..];
            var skillCall = new AgentRuntimeNativeToolCall(
                call.Id,
                "Skill",
                CreateSkillInput(skillName));

            return await AgentRuntimeSkillExecutor.ExecuteAsync(skillCall, cancellationToken);
        }

        // dsh 插件工具: extension-tool:extensionId/toolName → extension__id__tool（T-297）
        //
        // 复用 `AgentRuntimeExtensionExecutor`：它已经会发 `extension:execute-js-tool`
        // 反向请求，而壳侧那条早从固定失败桩换成了真转发。两条路（直接工具名
        // `extension__*` 与 `use_capability` 代理）最终落到 sidecar 的同一个 handler，
        // 不会出现「一边能调、一边报没实现」。
        if (capabilityId.StartsWith("extension-tool:", StringComparison.Ordinal))
        {
            var (extensionId, toolName) = ParseExtensionToolId(capabilityId);
            if (extensionId is null)
            {
                return EncodeError($"Invalid extension tool capability_id: {capabilityId}");
            }

            var extensionCall = new AgentRuntimeNativeToolCall(
                call.Id,
                $"extension__{extensionId}__{toolName}",
                arguments);

            // T-419：`workingFolder` 往下传 —— `dsh-tool-fs` 的相对路径靠
            // `exec.agent.session.header.cwd`，不传就报 `reading 'cwd'`。
            return await AgentRuntimeExtensionExecutor.ExecuteAsync(
                extensionCall, context, workingFolder, cancellationToken);
        }

        // Built-in tool: builtin:ToolName → dispatch via ToolDispatchRouter
        if (capabilityId.StartsWith("builtin:", StringComparison.Ordinal))
        {
            var toolName = capabilityId["builtin:".Length..];
            if (registry is null || !registry.IsRegistered(toolName))
            {
                return EncodeError($"Built-in tool not found: {toolName}");
            }

            // Verify the tool is explicitly exposed through the capability proxy.
            var category = registry.GetCategory(toolName);
            if (category is null
                || !IsProxyBuiltinVisible(registry, runContext, sessionMode, channelSession, toolName))
            {
                return EncodeError($"Tool '{toolName}' is not available through the capability proxy in this session mode.");
            }

            // Approval parity: a proxied built-in tool must honor the same
            // default-mode approval policy as a direct call. Without this,
            // write-class tools (NotebookEdit, Desktop*, …) bypass the user
            // confirmation the permission mode promises.
            var permissionMode = JsonHelpers.GetString(state.Parameters, "permissionMode");
            var needsApproval = string.Equals(permissionMode, "default", StringComparison.OrdinalIgnoreCase)
                && !state.SuppressTransportEvents
                && ToolCallProcessor.IsDefaultModeApprovalTool(toolName);
            if (needsApproval)
            {
                var approved = await RequestProxyApprovalAsync(
                    call.Id, toolName, arguments, state, context, cancellationToken);
                if (!approved)
                {
                    return EncodeError($"Tool call rejected by user: {toolName} (via use_capability)");
                }
            }

            var builtinCall = new AgentRuntimeNativeToolCall(
                call.Id,
                toolName,
                arguments);

            // 代理路径也要过同一道沙箱边界（S-79）：否则 Read/Write/Bash 经 use_capability
            // 绕一圈就跳出去了。策略就地算 —— 代理调用不像主循环那样有整批共享的机会。
            var (output, isError, _) = await ToolDispatchRouter.DispatchAsync(
                builtinCall, state, context, registry, workingFolder, projectId, sshConnectionId,
                Tools.PathBoundary.ResolvePolicy(state.Parameters));

            return output;
        }

        return EncodeError($"Unknown capability_id format for call: {capabilityId}");
    }

    /// <summary>
    /// Approval parity for proxied built-in tools: sends the same reverse-request
    /// the main loop uses and waits for the user's decision.
    /// </summary>
    private static async Task<bool> RequestProxyApprovalAsync(
        string toolCallId,
        string toolName,
        JsonElement arguments,
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var approvalParams = WorkerJsonHelper.BuildJsonElement(w =>
        {
            w.WriteStartObject();
            w.WriteString("toolCallId", toolCallId);
            w.WriteString("toolName", toolName);
            w.WriteString("source", "default-mode");
            w.WriteString("viaProxy", "use_capability");
            // T-594 §2.1：这两行以前没有，代理路径的写入类工具在渠道会话里必然弹窗 ——
            // 渲染端拿不到 channelSession，只能按桌面会话处理。
            w.WriteString("sessionId", state.SessionId);
            if (AgentRunContextPolicy.IsChannelSession(state.Parameters))
            {
                w.WriteBoolean("channelSession", true);
            }
            w.WritePropertyName("input");
            arguments.WriteTo(w);
            w.WriteEndObject();
        });

        var approvalTask = AgentRuntimeReverseRequests.RequestAsync(
            context, "sub-agent:approve-tool", approvalParams, cancellationToken);
        // T-595：与主循环那条审批同一口径 —— 代理路径也不许在切了 YOLO 之后继续挂在这儿。
        var bypassTask = state.WaitApprovalBypassAsync(cancellationToken);
        // T-594 §2.4：这条路径原来连上限都没有，渠道文本审批给 10 分钟、这边 300 s 就放弃，
        // 用户第 6 分钟回「同意」也放行不了。统一走同一套竞速。
        var (racedWinner, approvalTimedOut, _) = await ToolCallTimeout.RaceAsync<Task>(
            Task.WhenAny(approvalTask, bypassTask),
            ToolCallTimeout.HumanWaitLimit,
            cancellationToken);

        if (approvalTimedOut)
        {
            ToolCallTimeout.ObserveLater(approvalTask);
            WorkerLog.Warn(
                $"proxy tool approval timed out tool={toolName} id={toolCallId} — treated as not approved");
            return false;
        }

        if (ReferenceEquals(racedWinner, bypassTask))
        {
            await bypassTask.ConfigureAwait(false);
            return true;
        }

        var approvalResult = await approvalTask.ConfigureAwait(false);

        return approvalResult.ValueKind == JsonValueKind.Object &&
               approvalResult.TryGetProperty("approved", out var approvedVal) &&
               approvedVal.ValueKind == JsonValueKind.True;
    }
}
