using System.Buffers;
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent.Tools;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

/// <summary>
/// Handles tool call execution within an agent loop iteration.
/// Supports concurrency control via SemaphoreSlim.
/// Sub-agent (Task) tool calls have a separate concurrency limit.
/// </summary>
public static partial class ToolCallProcessor
{

    /// <summary>
    /// Executes a batch of tool calls with concurrency control.
    /// Calls that exceed the configured parallelism wait for a semaphore slot.
    /// </summary>
    public static async Task<List<AgentRuntimeToolResult>> ExecuteAsync(
        List<AgentRuntimeNativeToolCall> toolCalls,
        JsonElement parameters,
        AgentRuntimeRunState state,
        IWorkerRequestContext context)
    {
        var runContext = AgentRunContextPolicy.Resolve(parameters);
        // S-144：基准路径与沙箱根集合必须用同一个解析（含 projectId 回查）。各取各的时候，
        // run params 漏带 workingFolder 会让项目内的写入同时失去基准和根 —— 整个项目目录被判越界。
        var workingFolder = runContext.Scope == "project"
            ? PathBoundary.ResolveProjectWorkingFolder(parameters)
            : null;
        var projectId = runContext.Scope == "project"
            ? JsonHelpers.GetString(parameters, "projectId")
            : null;
        var sshConnectionId = runContext.Scope == "project"
            ? JsonHelpers.GetString(parameters, "sshConnectionId")
            : null;
        var maxParallelTools = Math.Max(1, JsonHelpers.GetInt(parameters, "maxParallelTools", 1));
        var registry = ToolModuleState.Registry;
        var availableMode = AgentRunContextPolicy.ResolveAvailableMode(parameters, runContext);
        // "default" permission mode asks the user to confirm write/delete/execute
        // class tools before execution. "whitelist"/"fullAccess" never pause here
        // (whitelist rules are enforced on the renderer side).
        var permissionMode = JsonHelpers.GetString(parameters, "permissionMode");
        var defaultModeApproval = string.Equals(permissionMode, "default", StringComparison.OrdinalIgnoreCase);

        // 沙箱边界（S-79）一批算一次：整批工具调用共用同一份根集合，
        // 免得跑到一半用户加了项目、前后两次调用判据不一样。
        var sandbox = PathBoundary.ResolvePolicy(parameters);

        // Two semaphores: one for regular tools, one for sub-agent (Task) calls.
        // This prevents a burst of Task calls from consuming all parallel slots
        // and blocking regular tools (or vice versa).
        //
        // Approval gating: in "default" permission mode, tools that require
        // approval must NOT run concurrently with other tools — a later tool
        // (e.g. deleting the file an earlier edit creates) could execute before
        // its dependency is even approved. Gate all calls behind a shared
        // approval barrier: each call waits until every earlier call's approval
        // (if any) has been resolved before it starts.
        var toolSemaphore = new SemaphoreSlim(maxParallelTools, maxParallelTools);
        var toolTasks = new List<Task<AgentRuntimeToolResult>>();

        // Barrier task chain: each gated call awaits the previous gated call's
        // approval phase. Ungated calls still run fully parallel.
        Task? approvalBarrier = null;
        var barrierLock = new object();

        foreach (var toolCall in toolCalls)
        {
            if (state.IsCancellationRequested)
            {
                break;
            }

            var channelSession = AgentRunContextPolicy.IsChannelSession(parameters);
            // Admission reads the tool's own declaration, the same one the list / inspect / call
            // paths read, so a declared tool cannot be hidden from the model yet still execute by name.
            var allowedByContext = AgentRunContextPolicy.IsToolAllowed(
                runContext, toolCall.Name, registry, channelSession);
            var allowedByMode = registry is null || registry.IsAvailableInMode(toolCall.Name, availableMode);
            if (!allowedByContext || !allowedByMode)
            {
                toolTasks.Add(RejectUnavailableToolAsync(
                    toolCall, state, context, runContext, allowedByContext));
                continue;
            }

            // fullAccess is YOLO: never create an approval barrier or dialog.
            var needsGate = defaultModeApproval && !state.SuppressTransportEvents &&
                IsDefaultModeApprovalTool(toolCall.Name);

            if (needsGate)
            {
                var prevBarrier = approvalBarrier;
                var gateTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                approvalBarrier = gateTcs.Task;

                var isTaskTool = SubAgentExecutor.IsTaskTool(toolCall.Name);
                if (!isTaskTool)
                {
                    await toolSemaphore.WaitAsync(state.CancellationToken);
                }
                toolTasks.Add(ExecuteGatedAsync(
                    toolCall, workingFolder, projectId, sshConnectionId, state, context,
                    isTaskTool ? null : toolSemaphore, registry,
                    defaultModeApproval, prevBarrier, gateTcs, sandbox));
            }
            else
            {
                // Pick the right semaphore based on whether this is a Task (sub-agent) call
                var isTaskTool = SubAgentExecutor.IsTaskTool(toolCall.Name);
                if (!isTaskTool)
                {
                    await toolSemaphore.WaitAsync(state.CancellationToken);
                }
                toolTasks.Add(ExecuteSingleAsync(
                    toolCall, workingFolder, projectId, sshConnectionId, state, context,
                    isTaskTool ? null : toolSemaphore, registry,
                    defaultModeApproval, sandbox));
            }
        }

        // Wait for all started tool tasks to complete
        var results = new List<AgentRuntimeToolResult>();
        if (toolTasks.Count > 0)
        {
            var completedResults = await Task.WhenAll(toolTasks);
            results.AddRange(completedResults);
        }

        return results;
    }

    /// <summary>
    /// T-7.1: Guarantees every tool call is paired with a result, in call order.
    ///
    /// On cancellation <see cref="ExecuteAsync"/> stops before starting the
    /// remaining calls, so the returned results cover only the calls that had
    /// already started. Writing those back as-is leaves the resident conversation
    /// with an assistant(tool_calls) message that has no matching tool result —
    /// the provider then rejects the NEXT request with HTTP 400
    /// ("An assistant message with 'tool_calls' must be followed by tool
    /// messages..."). Calls that never produced a result get the same
    /// interruption placeholder the restore path uses (see SessionRestoreTools).
    /// </summary>
    internal static List<AgentRuntimeToolResult> EnsureEveryCallHasResult(
        IReadOnlyList<AgentRuntimeNativeToolCall> toolCalls,
        IReadOnlyList<AgentRuntimeToolResult> results)
    {
        if (toolCalls.Count == 0) return [];

        if (results.Count == toolCalls.Count)
        {
            // Fast path: nothing was dropped (the common, non-cancelled case).
            return results as List<AgentRuntimeToolResult> ?? [.. results];
        }

        var byUseId = new Dictionary<string, AgentRuntimeToolResult>(StringComparer.Ordinal);
        foreach (var result in results)
        {
            byUseId[result.ToolUseId] = result;
        }

        var paired = new List<AgentRuntimeToolResult>(toolCalls.Count);
        foreach (var call in toolCalls)
        {
            paired.Add(byUseId.TryGetValue(call.Id, out var existing)
                ? existing
                : InterruptedToolResult(call.Id));
        }

        return paired;
    }

    internal static AgentRuntimeToolResult InterruptedToolResult(string toolUseId)
    {
        return new AgentRuntimeToolResult(
            toolUseId,
            AgentRuntimeProviderSupport.CreateStringElement(
                "[INTERRUPTED] This tool call was interrupted before it completed; " +
                "no result is available. Re-invoke the tool if you still need it."),
            true);
    }

    /// <summary>
    /// Executes a single tool call with event emission.
    /// The semaphore is released in a finally block to guarantee release on all paths.
    /// </summary>
    private static async Task<AgentRuntimeToolResult> ExecuteSingleAsync(
        AgentRuntimeNativeToolCall toolCall,
        string? workingFolder,
        string? projectId,
        string? sshConnectionId,
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        SemaphoreSlim? semaphore,
        ToolRegistry? registry,
        bool defaultModeApproval = false,
        PathBoundary.Policy sandbox = default)
    {
        try
        {
            var startedAt = AgentLoop.NowMs();
            var userApproved = false;

            // Proxy display rewrite: use_capability(action=call) is surfaced to
            // the renderer as the underlying tool call (real name + arguments),
            // so the chat shows a NotebookEdit/Desktop/... card instead of an
            // opaque "use_capability" card. The LLM-facing result keeps the
            // original use_capability id — only the display events are rewritten.
            var displayName = toolCall.Name;
            var displayInput = toolCall.Input;
            if (AgentRuntimeUseCapabilityExecutor.IsUseCapabilityTool(toolCall.Name))
            {
                var action = (JsonHelpers.GetString(toolCall.Input, "action") ?? string.Empty).Trim();
                if (string.Equals(action, "call", StringComparison.OrdinalIgnoreCase))
                {
                    var proxy = AgentRuntimeUseCapabilityExecutor.ResolveProxyDisplay(
                        JsonHelpers.GetString(toolCall.Input, "capability_id"),
                        toolCall.Input);
                    if (proxy is { } p)
                    {
                        displayName = p.Name;
                        displayInput = p.Input;
                    }
                }
            }

            await AgentRuntimeTools.EmitAsync(
                state, context,
                new AgentRuntimeStreamEvent(
                    "tool_call_start",
                    ToolCall: new AgentRuntimeToolCallState(
                        toolCall.Id,
                        displayName,
                        displayInput,
                        "running",
                        null,
                        null,
                        false,
                        startedAt,
                        null)));

            // Sub-agent approval check: when running inside a sub-agent
            // (SuppressTransportEvents = true), certain tools require user
            // approval before execution. The approval request is sent via
            // reverse-request to the renderer.
            if (RequiresApprovalBeforeExecution(toolCall, state, defaultModeApproval))
            {
                // Update status to pending_approval
                await AgentRuntimeTools.EmitAsync(
                    state, context,
                    new AgentRuntimeStreamEvent(
                        "tool_call_start",
                        ToolCall: new AgentRuntimeToolCallState(
                            toolCall.Id,
                            displayName,
                            displayInput,
                            "pending_approval",
                            null,
                            null,
                            true, // RequiresApproval
                            startedAt,
                            null)));

                WorkerLog.Info(
                    $"{(defaultModeApproval ? "default-mode" : "sub-agent")} tool approval requested " +
                    $"runId={state.RunId} tool={displayName} id={toolCall.Id}");

                // Send reverse-request to renderer and wait for response
                var approvalParams = new ArrayBufferWriter<byte>();
                using (var aw = new Utf8JsonWriter(approvalParams, WriteOptions))
                {
                    aw.WriteStartObject();
                    aw.WriteString("toolCallId", toolCall.Id);
                    aw.WriteString("toolName", displayName);
                    aw.WriteString("source", defaultModeApproval ? "default-mode" : "sub-agent");
                    // Concurrent tool calls emit approval requests independently;
                    // IPC arrival order is nondeterministic. startedAt lets the
                    // renderer queue dialogs in card order instead.
                    aw.WriteNumber("startedAt", startedAt);
                    // Channel runs have no renderer dialog to show. The renderer
                    // relays the prompt back into the channel instead, so it needs
                    // the owning session to find the channel binding and to match
                    // the user's reply against this tool call.
                    aw.WriteString("sessionId", state.SessionId);
                    if (AgentRunContextPolicy.IsChannelSession(state.Parameters))
                    {
                        aw.WriteBoolean("channelSession", true);
                    }
                    aw.WritePropertyName("input");
                    displayInput.WriteTo(aw);
                    aw.WriteEndObject();
                }
                using var approvalDoc = JsonDocument.Parse(approvalParams.WrittenMemory);
                // S-309：审批是「等人」的一种，必须有上限。超时的安全默认是「未获批准」，
                // 绝不是放行 —— 也因为如此，等待本身走竞速：到点就不等了，过期的答复丢弃。
                //
                // T-595：多竞速一路「豁免」—— 用户在这一轮跑到一半切了 YOLO 时，
                // 已经挂在审批上的这条必须立刻放行，否则他切完还得继续等弹窗（最多 300 s），
                // 体感仍是「没生效」。
                var approvalTask = AgentRuntimeReverseRequests.RequestAsync(
                    context, "sub-agent:approve-tool", approvalDoc.RootElement.Clone(),
                    state.CancellationToken);
                var bypassTask = state.WaitApprovalBypassAsync(state.CancellationToken);
                var (racedWinner, approvalTimedOut, _) = await ToolCallTimeout.RaceAsync<Task>(
                    Task.WhenAny(approvalTask, bypassTask),
                    ToolCallTimeout.HumanWaitLimit,
                    state.CancellationToken);

                var approved = false;
                if (!approvalTimedOut && ReferenceEquals(racedWinner, bypassTask))
                {
                    approved = true;
                    WorkerLog.Info(
                        $"tool approval bypassed by YOLO switch runId={state.RunId} " +
                        $"tool={displayName} id={toolCall.Id}");
                }
                else if (!approvalTimedOut && racedWinner is not null && approvalTask.IsCompleted)
                {
                    var approvalResult = await approvalTask;
                    if (approvalResult.ValueKind == JsonValueKind.Object &&
                        approvalResult.TryGetProperty("approved", out var approvedVal) &&
                        approvedVal.ValueKind == JsonValueKind.True)
                    {
                        approved = true;
                    }
                }

                if (approvalTimedOut)
                {
                    // 竞速已经走了，但审批本身还挂在那儿等一个可能永远不来的答复：
                    // 交给 ObserveLater 吞掉它日后的异常，否则会变成 UnobservedTaskException。
                    ToolCallTimeout.ObserveLater(approvalTask);
                }
                userApproved = approved;

                if (!approved)
                {
                    // The LLM must see WHY nothing happened: the user blocked
                    // this step. Without this it assumes success and plans the
                    // next action (e.g. deleting a file the rejected edit was
                    // supposed to create) on a false premise.
                    //
                    // S-309：超时没答 ≠ 用户拒绝。文案必须能区分，否则模型会去问
                    // 「你为什么拒绝」，而用户压根没看到这个弹窗。
                    var rejectMsg = approvalTimedOut
                        ? ToolCallTimeout.Message(
                            ToolCallTimeout.Kind.NotApproved, displayName, ToolCallTimeout.HumanWaitLimit)
                        : $"[USER REJECTED] The user declined to run {displayName}. " +
                          "This tool call did NOT execute. Do not assume any effect from it. " +
                          "Ask the user how to proceed or adjust your plan before retrying.";
                    if (approvalTimedOut)
                    {
                        WorkerLog.Warn(
                            $"agent approval timed out runId={state.RunId} tool={displayName} id={toolCall.Id} " +
                            $"limitMs={(long)ToolCallTimeout.HumanWaitLimit.TotalMilliseconds} — treated as not approved");
                    }
                    var rejectAt = AgentLoop.NowMs();
                    await AgentRuntimeTools.EmitAsync(
                        state, context,
                        new AgentRuntimeStreamEvent(
                            "tool_call_result",
                            ToolCallId: toolCall.Id,
                            ToolName: displayName,
                            ToolCall: new AgentRuntimeToolCallState(
                                toolCall.Id,
                                displayName,
                                displayInput,
                                "rejected",
                                AgentRuntimeProviderSupport.CreateStringElement(rejectMsg),
                                rejectMsg,
                                false,
                                startedAt,
                                rejectAt)));

                    return new AgentRuntimeToolResult(
                        toolCall.Id,
                        AgentRuntimeProviderSupport.CreateStringElement(rejectMsg),
                        true);
                }

                // Approved — update status back to running
                await AgentRuntimeTools.EmitAsync(
                    state, context,
                    new AgentRuntimeStreamEvent(
                        "tool_call_start",
                        ToolCall: new AgentRuntimeToolCallState(
                            toolCall.Id,
                            displayName,
                            displayInput,
                            "running",
                            null,
                            null,
                            false,
                            startedAt,
                            null)));
            }

            // Dispatch to the appropriate executor
            // S-309: 走「到点必回」的竞速版，而不是直接 await —— 落档见 ToolCallTimeout。
            var (toolOutput, isToolError, toolContentBlocks) = await DispatchWithTimeoutAsync(
                toolCall, state, context, registry, workingFolder, projectId, sshConnectionId, sandbox,
                ToolCallTimeout.Resolve(toolCall));

            // When this call went through user approval, tell the LLM explicitly:
            // it paused here waiting for the user, and the user allowed this step.
            // This closes the causal loop — otherwise approval is invisible to it.
            if (userApproved)
            {
                toolOutput = "[USER APPROVED] The user reviewed and allowed this step.\n\n" + toolOutput;
            }

            var completedAt = AgentLoop.NowMs();

            await AgentRuntimeTools.EmitAsync(
                state, context,
                new AgentRuntimeStreamEvent(
                    "tool_call_result",
                    ToolCallId: toolCall.Id,
                    ToolName: displayName,
                    ToolCall: new AgentRuntimeToolCallState(
                        toolCall.Id,
                        displayName,
                        displayInput,
                        isToolError ? "error" : "completed",
                        AgentRuntimeProviderSupport.CreateStringElement(toolOutput),
                        isToolError ? toolOutput : null,
                        false,
                        startedAt,
                        completedAt)));

            var truncatedOutput = ApplyToolOutputLimit(toolCall, toolOutput, state.SessionId);
            if (!ReferenceEquals(truncatedOutput, toolOutput) && truncatedOutput != toolOutput)
            {
                WorkerLog.Warn(
                    $"agent tool output truncated runId={state.RunId} tool={toolCall.Name} " +
                    $"originalBytes={Encoding.UTF8.GetByteCount(toolOutput)} " +
                    $"truncatedBytes={Encoding.UTF8.GetByteCount(truncatedOutput)}");
            }

            WorkerLog.Debug(
                $"agent tool executed runId={state.RunId} tool={toolCall.Name} " +
                $"id={toolCall.Id} error={isToolError} outputLen={truncatedOutput.Length}");

            return new AgentRuntimeToolResult(
                toolCall.Id,
                // S-145: 内部工具可以返回结构化 content（Read 读图 → image 块）。有它就用它 ——
                // 文本截断是按字符做的，对 base64 图像块没有意义也不该动它。
                toolContentBlocks ?? AgentRuntimeProviderSupport.CreateStringElement(truncatedOutput),
                isToolError ? true : null);
        }
        finally
        {
            semaphore?.Release();
        }
    }

    private static readonly JsonWriterOptions WriteOptions = new()
    {
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };
}
