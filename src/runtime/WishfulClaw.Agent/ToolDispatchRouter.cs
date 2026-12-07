// 500-line exemption (line count per this file as of 2026-10-28, up from before 2026-09-22 as tool families
// kept landing). This is
// one ordered if/else chain, not a grab-bag: the order of the branches IS the routing contract (an
// earlier branch wins, so the admission checks must stay above the generic ones), and every branch is
// three lines of delegate-and-catch. Splitting it would spread a single decision table across files
// and make "which branch wins" a question you answer by opening several of them. See AGENTS.md.
using System.Text.Json;
using WishfulClaw.Agent.Modules.Extensions;
using WishfulClaw.Agent.Tools.ShellTools;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

/// <summary>
/// Routes tool calls to the appropriate executor.
/// Extracted from ToolCallProcessor for maintainability.
/// </summary>
public static class ToolDispatchRouter
{
    /// <summary>
    /// Dispatches a single tool call to the matching executor.
    /// Returns (toolOutput, isToolError, contentBlocks).
    /// <c>contentBlocks</c> 仅由 C# 内部工具（registry 分支）填充，非 null 时它就是该
    /// tool_result 的 content 数组（S-145：Read 读图返回 image 块）。
    /// </summary>
    public static async Task<(string Output, bool IsError, JsonElement? ContentBlocks)> DispatchAsync(
        AgentRuntimeNativeToolCall toolCall,
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        ToolRegistry? registry,
        string? workingFolder,
        string? projectId,
        string? sshConnectionId,
        Tools.PathBoundary.Policy sandbox)
    {
        var toolOutput = string.Empty;
        var isToolError = false;
        JsonElement? contentBlocks = null;

        // T-397 刀 A：命令进 shell 之前过一道 gate。Terminal 走 reverse 回主进程、Bash 走
        // shell executor，两条路在分发前先挡一次 —— 远端命令不算（那不是我们的壳）。
        var remoteShell = AgentRuntimeSshToolExecutor.ShouldRouteToSsh(toolCall.Name, toolCall.Input, state.Parameters);
        if (ShellSelfGuard.RejectionForToolCall(
                toolCall.Name,
                toolCall.Input,
                remoteShell)
            is { } selfGuardRefusal)
        {
            return (selfGuardRefusal, true, null);
        }

        // T-565：用 shell 读 / 搜文件之前再一道闸。同一回合对同一目标第一次放行（只记 INFO），
        // 第二次起拒绝并给出可直接粘的文件工具调用 —— 拦的理由是那条路永远可用、
        // 输出又失真，重试几次就绕成死循环（需求 §二 三层缺口）。
        if (ShellFileReadGuard.RejectionForToolCall(
                toolCall.Name,
                toolCall.Input,
                remoteShell,
                state.RunId)
            is { } fileReadRefusal)
        {
            return (fileReadRefusal, true, null);
        }

        // Cron/background runs are non-interactive: never wait for a renderer/user
        // answer. Return a tool error so the model can continue autonomously.
        if (AgentRuntimeAskUserExecutor.IsAskUserTool(toolCall.Name) &&
            JsonHelpers.GetBool(state.Parameters, "nonInteractive", false))
        {
            const string message = "This is a background scheduled task and cannot wait for user answers. Continue without asking the user.";
            return (message, true, null);
        }

        // Sandbox elevation is an interactive reverse-request too: a background run has
        // nobody to approve it, so it must not sit waiting on a prompt nobody can answer.
        if (AgentRuntimeSandboxElevationExecutor.IsSandboxElevationTool(toolCall.Name) &&
            JsonHelpers.GetBool(state.Parameters, "nonInteractive", false))
        {
            const string message = "This is a background scheduled task and cannot wait for user approval. Continue without requesting sandbox elevation.";
            return (message, true, null);
        }

        // AskUserQuestion: route to renderer via reverse-request
        if (AgentRuntimeAskUserExecutor.IsAskUserTool(toolCall.Name))
        {
            try
            {
                var result = await AgentRuntimeAskUserExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                toolOutput = result.Content.ValueKind == JsonValueKind.String
                ? result.Content.GetString() ?? string.Empty
                : result.Content.ToString();
                isToolError = result.IsError;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                toolOutput = $"AskUser tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Sandbox elevation: reverse-request to the renderer (desktop dialog / channel text
        // approval). Same family as AskUser, so it stays next to it — before the Desktop branch.
        else if (AgentRuntimeSandboxElevationExecutor.IsSandboxElevationTool(toolCall.Name))
        {
            try
            {
                var result = await AgentRuntimeSandboxElevationExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                toolOutput = result.Content.ValueKind == JsonValueKind.String
                ? result.Content.GetString() ?? string.Empty
                : result.Content.ToString();
                isToolError = result.IsError;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                toolOutput = $"Sandbox elevation tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Desktop control: route to main process via reverse-request
        else if (AgentRuntimeDesktopExecutor.IsDesktopTool(toolCall.Name))
        {
            try
            {
                var result = await AgentRuntimeDesktopExecutor.ExecuteAsync(
                toolCall, context, workingFolder, state.CancellationToken);
                toolOutput = result.Content.ValueKind == JsonValueKind.String
                ? result.Content.GetString() ?? string.Empty
                : result.Content.ToString();
                isToolError = result.IsError;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                toolOutput = $"Desktop tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // use_capability: unified proxy for MCP tools and Skills
        else if (AgentRuntimeUseCapabilityExecutor.IsUseCapabilityTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeUseCapabilityExecutor.ExecuteAsync(
                    toolCall, state, context, registry, workingFolder, projectId, sshConnectionId, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"use_capability execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // WebFetch: executed directly in Worker (HTTP request)
        else if (AgentRuntimeWebFetchExecutor.IsWebFetchTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeWebFetchExecutor.ExecuteAsync(
                toolCall, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                toolOutput = $"Web fetch execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Browser tool calls: route to renderer via reverse-request
        else if (AgentRuntimeBrowserExecutor.IsBrowserTool(toolCall.Name))
        {
            try
            {
                var result = await AgentRuntimeBrowserExecutor.ExecuteAsync(
                toolCall, state.Parameters, state.RunId, context, state.CancellationToken);
                toolOutput = result.Content.ValueKind == JsonValueKind.String
                ? result.Content.GetString() ?? string.Empty
                : result.Content.ToString();
                isToolError = result.IsError;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                toolOutput = $"Browser tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Widget: pure Worker, no I/O
        else if (AgentRuntimeWidgetExecutor.IsWidgetTool(toolCall.Name))
        {
            toolOutput = AgentRuntimeWidgetExecutor.Execute(toolCall);
            isToolError = IsJsonError(toolOutput);
        }
        // Skill: reads SKILL.md from disk
        else if (AgentRuntimeSkillExecutor.IsSkillTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeSkillExecutor.ExecuteAsync(toolCall, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Skill tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // NotebookEdit: Jupyter notebook cell editing
        else if (AgentRuntimeNotebookEditExecutor.IsNotebookEditTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeNotebookEditExecutor.ExecuteAsync(toolCall, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"NotebookEdit tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Goal: SQLite persistence plus Orchestrator runtime state
        else if (AgentRuntimeGoalExecutor.IsGoalTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeGoalExecutor.ExecuteAsync(
                toolCall, state, context);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Goal tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Task: session-scoped agent Todo (SQLite-backed, OpenCowork semantics)
        else if (AgentRuntimeTaskExecutor.IsTaskTool(toolCall.Name))
        {
            toolOutput = AgentRuntimeTaskExecutor.Execute(toolCall, state.Parameters);
            isToolError = IsJsonError(toolOutput);
        }
        // PlanMode: file-based plan management
        else if (AgentRuntimePlanExecutor.IsPlanTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimePlanExecutor.ExecuteAsync(
                toolCall, state.Parameters, state.RunId, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);

            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Plan tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // CodeCompatible: PowerShell / Monitor
        else if (AgentRuntimeCodeCompatibleExecutor.IsCodeCompatibleTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeCodeCompatibleExecutor.ExecuteAsync(
                toolCall, state.Parameters, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Code compatible tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // MCP: reverse-request to Main/renderer
        else if (AgentRuntimeMcpExecutor.IsMcpTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeMcpExecutor.ExecuteAsync(
                toolCall, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"MCP tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Extension: reverse-request to Main/renderer
        else if (AgentRuntimeExtensionExecutor.IsExtensionTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeExtensionExecutor.ExecuteAsync(
                toolCall, context, workingFolder, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Extension tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Notify: reverse-request to Main process
        else if (AgentRuntimeNotifyExecutor.IsNotifyTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeNotifyExecutor.ExecuteAsync(
                toolCall, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Notify tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // ImageGenerate: reverse-request to Main process
        else if (AgentRuntimeImageGenerateExecutor.IsImageGenerateTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeImageGenerateExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"ImageGenerate tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Cron: reverse-request to Main process
        else if (AgentRuntimeCronExecutor.IsCronTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeCronExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Cron tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // CronRuns: read-only query against the local DB (no reverse-request — the rows are
        // already local, and DbCronRunTools.List's orphan sweep would need the renderer's
        // live run ids). Kept out of IsCronTool so the reverse path stays untouched.
        else if (string.Equals(toolCall.Name, AgentRuntimeCronRunReader.ToolName, StringComparison.Ordinal))
        {
            try
            {
                toolOutput = AgentRuntimeCronRunReader.Execute(toolCall);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Cron tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // T-481：装插件 —— reverse-request 到 sidecar 的安装流水线（等到底才回话）
        else if (AgentRuntimeExtensionToolExecutor.IsExtensionTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeExtensionToolExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Extension tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Plugin: reverse-request to Main process
        else if (AgentRuntimePluginExecutor.IsPluginTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimePluginExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Plugin tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // ChannelPlugin: reverse-request to Main process
        else if (AgentRuntimeChannelPluginExecutor.IsChannelPluginTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeChannelPluginExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Channel plugin tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Skill management: reverse-request to renderer
        else if (AgentRuntimeSkillManagementExecutor.IsSkillManagementTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeSkillManagementExecutor.ExecuteAsync(
                    toolCall, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Skill management tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // SSH info: list connections via reverse-request to Main process
        else if (AgentRuntimeSshToolExecutor.IsSshInfoTool(toolCall.Name))
        {
            try
            {
                (toolOutput, isToolError) = await AgentRuntimeSshToolExecutor.ExecuteListConnectionsAsync(
                    context, state.CancellationToken);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"SSH info tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Terminal: start/read/stop a long-lived process in the bottom dock, via Main process
        else if (AgentRuntimeTerminalExecutor.IsTerminalTool(toolCall.Name))
        {
            try
            {
                (toolOutput, isToolError) = await AgentRuntimeTerminalExecutor.ExecuteAsync(
                    toolCall, state.Parameters, context, state.CancellationToken);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Terminal tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // SSH remote execution: route Bash/Shell to remote server when sshConnectionId is present
        else if (AgentRuntimeSshToolExecutor.ShouldRouteToSsh(
            toolCall.Name, toolCall.Input, state.Parameters))
        {
            try
            {
                (toolOutput, isToolError) = await AgentRuntimeSshToolExecutor.ExecuteAsync(
                    toolCall, state.Parameters, context, state.CancellationToken);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"SSH tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Project management tools: list_projects / get_project_details / create_session / create_project / send_session_message / update_session_follow_up
        else if (AgentRuntimeProjectExecutor.IsProjectTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeProjectExecutor.ExecuteAsync(
                toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Project tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Global agent task tools: list_global_tasks / create_global_task / update_global_task /
        // list_global_dispatches / send_work_request / update_dispatch
        else if (AgentRuntimeGlobalTaskExecutor.IsGlobalTaskTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeGlobalTaskExecutor.ExecuteAsync(
                    toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Global task tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // Global dispatch reply: target sessions report results back to the global agent
        else if (AgentRuntimeGlobalDispatchReplyExecutor.IsGlobalDispatchReplyTool(toolCall.Name))
        {
            try
            {
                toolOutput = await AgentRuntimeGlobalDispatchReplyExecutor.ExecuteAsync(
                    toolCall, state.Parameters, context, state.CancellationToken);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Dispatch reply tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        // S-301: the agent reading back the user's own messages in this session.
        else if (AgentRuntimeSessionHistoryExecutor.IsSessionHistoryTool(toolCall.Name))
        {
            try
            {
                toolOutput = AgentRuntimeSessionHistoryExecutor.Execute(toolCall.Input, state.Parameters);
                isToolError = IsJsonError(toolOutput);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Session history tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        else if (SubAgentExecutor.IsTaskTool(toolCall.Name))
        {
            try
            {
                var result = await SubAgentExecutor.ExecuteAsync(
                toolCall.Input, state.Parameters, state, context, toolCall.Id);
                toolOutput = result.Content;
                isToolError = result.IsError;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                toolOutput = $"Sub-agent execution failed: {ex.Message}";
                isToolError = true;
            }
        }
        else if (GoalProgressTool.IsGoalProgressTool(toolCall.Name))
        {
            try
            {
                toolOutput = await GoalProgressTool.ExecuteAsync(toolCall, state, context);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                toolOutput = $"Goal progress recording failed: {ex.Message}";
                isToolError = true;
            }
        }
        else if (registry is not null && registry.TryGetExecutor(toolCall.Name, out var executor))
        {
            try
            {
                var toolContext = new ToolExecutionContext(
                workingFolder, state.SessionId, state.RunId, projectId, sshConnectionId, state.CancellationToken,
                sandbox.Enabled, sandbox.Roots, toolCall.Id,
                JsonHelpers.GetBool(state.Parameters, "supportsVision", true),
                // S-145 §六：Read 命中视频时靠这条通路把帧从渲染端取回来（解码器只在那边）。
                AgentRuntimeVideoFrameExtraction.CreateExtractor(context));
                var result = await executor!.ExecuteAsync(toolCall.Input, toolContext);
                toolOutput = result.Content;
                isToolError = result.IsError;
                contentBlocks = result.ContentBlocks;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Tools.PathSandboxViolationException ex)
            {
                // 预期内的拒绝，不是故障：消息原样交给模型（不带 "Tool execution failed"
                // 前缀，免得它把这句当成崩溃而反复重试同一条路径）。
                toolOutput = ex.Message;
                isToolError = true;
            }
            catch (Exception ex)
            {
                toolOutput = $"Tool execution failed: {ex.Message}";
                isToolError = true;
            }
        }

        return (toolOutput, isToolError, contentBlocks);
    }

    /// <summary>
    /// Checks if a JSON string contains an "error" property with a meaningful
    /// value. TL-5: an "error": null (or empty) key is a success convention in
    /// many APIs and must not be flagged as a tool error.
    /// </summary>
    public static bool IsJsonError(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.TryGetProperty("error", out var errorEl) &&
                   errorEl.ValueKind != JsonValueKind.Null &&
                   errorEl.ValueKind != JsonValueKind.Undefined &&
                   (errorEl.ValueKind != JsonValueKind.String || !string.IsNullOrWhiteSpace(errorEl.GetString()));
        }
        catch
        {
            return false;
        }
    }
}
