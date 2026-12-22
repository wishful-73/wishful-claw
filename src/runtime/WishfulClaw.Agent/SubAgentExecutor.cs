/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Buffers;
using System.Text;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

/// <summary>
/// Executes sub-agent (Task) tool calls.
/// Creates a child AgentRuntimeRunState, builds child parameters, runs a full
/// AgentLoop, and returns the final assistant message as the tool result.
///
/// Architecture references:
/// - WishfulClaw: AgentRuntimeSubAgentExecutor.cs (child state, event emission, prompt building)
/// - Reasonix: task.go (system prompt design, tool filtering, depth limiting)
/// </summary>
public static partial class SubAgentExecutor
{
    private const string TaskToolName = "Task";
    private const string CustomSubAgentType = "custom";
    private const int MaxSubAgentDepth = 2;

    public static bool IsTaskTool(string toolName)
    {
        return string.Equals(toolName, TaskToolName, StringComparison.Ordinal);
    }

    /// <summary>
    /// Executes a Task tool call by spawning a child agent loop. T-654: always background.
    /// </summary>
    public static async Task<ToolResult> ExecuteAsync(
        JsonElement input,
        JsonElement parameters,
        AgentRuntimeRunState parentState,
        IWorkerRequestContext context,
        string toolCallId)
    {
        var error = ResolveTaskCall(input, parameters, out var definition, out var prompt, out var currentDepth);
        if (error is not null)
        {
            return error;
        }

        // T-654：Task 派单只剩后台一种。旧调用 / 旧提示词即便还带 background: false，
        // 这里也不再读取 —— 一律按后台立即返回，绝不能阻塞主会话。
        //
        // S-178: sub_agent_start is deliberately NOT emitted here any more. Emitting it
        // before the concurrency gate lit up every card as "working" even while the
        // sub-agent was still queued. AcquireSubAgentSlotAsync emits queued/start
        // instead, so "card turned on" means "actually running".
        return await ExecuteBackgroundAsync(
            input, parameters, definition, prompt,
            currentDepth, parentState, context, toolCallId);
    }

    /// <summary>
    /// Shared validation / resolution for a Task call (used by the Task path and the
    /// Goal inline path). Returns null on success; otherwise the error ToolResult.
    /// </summary>
    private static ToolResult? ResolveTaskCall(
        JsonElement input,
        JsonElement parameters,
        out SubAgentDefinition definition,
        out string prompt,
        out int currentDepth)
    {
        // Sub-agent type is optional — defaults to "custom" (general-purpose).
        // The .md file preset mechanism is available but not required.
        var subAgentType = JsonHelpers.GetString(input, "subagent_type")?.Trim() ?? CustomSubAgentType;
        var resolved = ResolveDefinition(subAgentType, parameters, input);
        if (resolved is null)
        {
            definition = null!;
            prompt = string.Empty;
            currentDepth = 0;
            return ErrorResult($"Unknown subagent_type \"{subAgentType}\".");
        }

        definition = resolved;
        currentDepth = GetSubAgentDepth(parameters);
        prompt = BuildPromptText(input);

        // Depth check — prevent infinite recursion
        if (currentDepth >= MaxSubAgentDepth)
        {
            return ErrorResult(
                $"Maximum sub-agent depth ({MaxSubAgentDepth}) reached. " +
                "Cannot spawn another sub-agent.");
        }

        if (string.IsNullOrWhiteSpace(prompt))
        {
            return ErrorResult("Task requires a non-empty prompt.");
        }

        return null;
    }

    // ── Inline execution (synchronous; Goal orchestrator helpers only) ──

    /// <summary>
    /// T-654：同步跑完一次子 agent 并返回最终结果。仅限 Goal 编排器内部 await 的辅助调用
    /// （拆解 / 评估 / 决策 / 429 探测 / 任务执行）—— 它们本身就运行在后台编排循环里，需要
    /// 拿到返回值才能推进。Task 工具派单不走这里（ExecuteAsync 恒走 ExecuteBackgroundAsync）。
    /// </summary>
    internal static async Task<ToolResult> ExecuteInlineAsync(
        JsonElement input,
        JsonElement parameters,
        AgentRuntimeRunState parentState,
        IWorkerRequestContext context,
        string toolCallId)
    {
        var error = ResolveTaskCall(input, parameters, out var definition, out var prompt, out var currentDepth);
        if (error is not null)
        {
            return error;
        }

        return await ExecuteInlineCoreAsync(
            input, parameters, definition, prompt,
            currentDepth, parentState, context, toolCallId);
    }

    private static async Task<ToolResult> ExecuteInlineCoreAsync(
        JsonElement input,
        JsonElement parameters,
        SubAgentDefinition definition,
        string prompt,
        int currentDepth,
        AgentRuntimeRunState parentState,
        IWorkerRequestContext context,
        string toolCallId)
    {
        var description = JsonHelpers.GetString(input, "description") ?? definition.Name;

        // Register in the registry so SubAgentStatus/SubAgentDetail can query it
        BackgroundSubAgentRegistry.Register(
            toolUseId: toolCallId, agentName: definition.Name,
            description: description, prompt: prompt, isBackground: false,
            sessionId: parentState.SessionId);

        var childParameters = BuildChildParameters(
            parameters, definition, prompt, currentDepth + 1);

        var childRunId = $"subagent-{toolCallId}-{Guid.NewGuid():N}";
        var childState = new AgentRuntimeRunState(childRunId, parentState.SessionId);
        childState.SuppressTransportEvents = true;

        var collector = CreateCollector(parentState, context, definition.Name, toolCallId);
        childState.EventObserver = collector.ObserveAsync;
        childState.ReplaceParameters(childParameters);

        // S-308：内联子 agent 本来被父 run 的 CancellationToken 覆盖，但那只解决「连坐」，
        // 解决不了「单独停这一个」。登记一条自己的停止句柄，两条通路并存。
        SubAgentRunControl.Register(toolCallId, childState);

        using var parentCancellationRegistration = parentState.CancellationToken.Register(
            static state => ((AgentRuntimeRunState)state!).Cancel("parent"),
            childState);

        string subAgentOutput;
        bool subAgentError = false;
        // 报告是否由子 agent 真正产出（兜底文案、取消、异常都不算）。
        // 渲染端用这个值决定 reportStatus，不再靠 output.Length > 0 —— Worker 会把空输出
        // 兜底成一句话，那条判据恒真，报告缺失会被误报成已提交。
        var reportProduced = false;

        try
        {
            using var concurrencyLease = await AcquireSubAgentSlotAsync(
                definition, toolCallId, input, parentState, context,
                childState.CancellationToken, isBackground: false);
            await AgentLoop.ExecuteLoopAsync(childParameters, childState, context);
            subAgentOutput = collector.GetFinalOutput();
            reportProduced = !string.IsNullOrWhiteSpace(subAgentOutput);

            if (!reportProduced)
            {
                subAgentOutput = "Sub-agent completed but produced no output.";
                subAgentError = true;
            }
        }
        catch (OperationCanceledException) when (childState.IsCancellationRequested)
        {
            subAgentOutput = "子 agent 已取消。";
            subAgentError = true;
        }
        catch (Exception ex)
        {
            // T-630：以前只打 ex.Message，2026-12-11 两次崩溃（15 次 / 45 次调用）都因此
            // 拿不到堆栈，只能猜「大概是谁在枚举」。内联路径同样要打完整 ex。
            WorkerLog.Warn(
                $"sub-agent failed parentRunId={parentState.RunId} toolUseId={toolCallId} " +
                $"error={ex}");
            subAgentOutput = $"子 agent 执行失败：{ex.Message}";
            subAgentError = true;
        }
        finally
        {
            // S-308：注销必须在 Dispose() 之前（见 SubAgentRunControl 的说明）。
            SubAgentRunControl.Unregister(toolCallId);
            // The sub-agent conversation is isolated under its runId (see
            // AgentLoop); remove it so isolated conversations don't leak.
            SessionConversationManager.Remove($"__subagent__{childRunId}");
            childState.Dispose();
        }

        // S-36: 报告落库。父 run 结束之后流式文本就断了，只有这里的 GetFinalOutput()
        // 是完整的 —— 写进库才能让主会话在父 run 已结束时、以及界面重启之后都拿到结论。
        if (reportProduced)
        {
            SubAgentReportStore.SaveFinalOutput(
                toolCallId,
                parentState.SessionId,
                definition.Name,
                subAgentOutput,
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                success: !subAgentError);
        }

        // Update registry with final state
        if (subAgentError && childState.IsCancellationRequested)
        {
            BackgroundSubAgentRegistry.MarkCancelled(toolCallId);
        }
        else if (subAgentError)
        {
            BackgroundSubAgentRegistry.Fail(
                toolCallId, subAgentOutput, collector.ToolCallCount,
                collector.Iterations, BuildToolCallEntries(collector.ToolCallSummaries));
        }
        else
        {
            BackgroundSubAgentRegistry.Complete(
                toolCallId, subAgentOutput, collector.ToolCallCount,
                collector.Iterations, BuildToolCallEntries(collector.ToolCallSummaries));
        }

        // Goal-orchestrated run: hand the host-observed tool receipts to the
        // orchestrator's evidence sink so the evaluator sees what actually ran.
        if (parentState.GoalEvidenceSink is { } sink)
        {
            foreach (var s in collector.ToolCallSummaries)
            {
                sink.Record(s.Name, ExtractKeyParam(s.Name, s.Input), s.Status == "completed");
            }
        }

        var toolCallSummary = BuildToolCallSummary(collector.ToolCallSummaries);
        var toolResultText = string.IsNullOrEmpty(toolCallSummary)
            ? subAgentOutput
            : subAgentOutput + "\n\n" + toolCallSummary;

        var resultJson = BuildResultJson(
            definition.Name, toolCallId, subAgentOutput, !subAgentError, childState.StopReason,
            collector.ToolCallCount, collector.Iterations, reportProduced);

        await AgentRuntimeTools.EmitAsync(
            parentState, context,
            new AgentRuntimeStreamEvent(
                "sub_agent_end",
                SubAgentName: definition.Name,
                ToolUseId: toolCallId,
                Result: resultJson));

        WorkerLog.Info(
            $"sub-agent end parentRunId={parentState.RunId} toolUseId={toolCallId} " +
            $"agent={definition.Name} success={!subAgentError} " +
            $"outputLen={subAgentOutput.Length} toolCalls={collector.ToolCallCount} " +
            $"iterations={collector.Iterations} mode=inline");

        return new ToolResult(toolResultText, subAgentError);
    }

    // ── Background execution (fire-and-forget, non-blocking) ──


    private static SubAgentRunCollector CreateCollector(
        AgentRuntimeRunState parentState,
        IWorkerRequestContext context,
        string agentName,
        string toolCallId)
    {
        var collector = new SubAgentRunCollector
        {
            ForwardEvent = async (evt) =>
            {
                // Goal-orchestrated runs are background-only (user-directed
                // redesign): no per-event forwarding at all — no text deltas,
                // no tool_call/iteration goal_activity feed. The panel is a
                // pull-based checker (polls the DB); the final report lands in
                // goal_plan_tasks via the orchestrator. This kills the seq
                // flood and the push traffic entirely for goal runs.
                if (parentState.GoalEventContext is not null)
                {
                    return;
                }

                var wrappedEvent = evt with
                {
                    SubAgentName = agentName,
                    ToolUseId = toolCallId
                };

                // The parent run may have finalized (completed normally or
                // stopped) while a background sub-agent is still running; its
                // transport/observer are disposed at that point. A forwarding
                // failure must NEVER propagate into the child loop or the
                // whole sub-agent would die just because the parent went away
                // — swallow and keep running so it can still deliver its
                // result through the session notification path.
                try
                {
                    await AgentRuntimeTools.EmitAsync(parentState, context, wrappedEvent);

                    // Goal-orchestrated execution: also tag the event with the goal
                    // context so the Goal panel can render a live activity feed.
                    if (parentState.GoalEventContext is { } goalCtx)
                    {
                        var activity = BuildGoalActivityEvent(goalCtx, evt);
                        if (activity is not null)
                        {
                            await AgentRuntimeTools.EmitAsync(parentState, context, activity);
                        }
                    }
                }
                catch (Exception ex)
                {
                    WorkerLog.Debug(
                        $"sub-agent event forward skipped parentGone=true toolUseId={toolCallId} " +
                        $"eventType={evt.Type} error={ex.GetType().Name}: {ex.Message}");
                }
            }
        };

        // 进度实时通道：`SubAgentStatus` 在子 agent 运行期间必须能报出「动了几次」，
        // 不能等 ExecuteLoopAsync 整个跑完才更新一次 —— 否则运行中恒为 0/0，
        // 查询方会把正在跑的子 agent 判成「还没启动」。
        collector.ProgressChanged = () => BackgroundSubAgentRegistry.UpdateProgress(
            toolCallId, collector.ToolCallCount, collector.Iterations,
            BuildToolCallEntries(collector.ToolCallSummaries));

        return collector;
    }

    /// <summary>
    /// Builds a user message that gets injected into the parent conversation
    /// when a background sub-agent completes.
    /// </summary>


    private static int GetSubAgentDepth(JsonElement parameters)
    {
        return JsonHelpers.GetInt(parameters, "subAgentDepth", 0);
    }

    private static ToolResult ErrorResult(string message)
    {
        return new ToolResult(message, IsError: true, Error: message);
    }
}
