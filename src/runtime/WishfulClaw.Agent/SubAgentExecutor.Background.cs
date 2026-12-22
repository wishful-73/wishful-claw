using System.Buffers;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

public static partial class SubAgentExecutor
{

    private static Task<ToolResult> ExecuteBackgroundAsync(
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

        // Register in the background registry so SubAgentStatus can query it
        BackgroundSubAgentRegistry.Register(toolUseId: toolCallId, agentName: definition.Name, description: description, prompt: prompt, isBackground: true, sessionId: parentState.SessionId);

        var childParameters = BuildChildParameters(
            parameters, definition, prompt, currentDepth + 1);

        var childRunId = $"subagent-bg-{toolCallId}-{Guid.NewGuid():N}";
        var childState = new AgentRuntimeRunState(childRunId, parentState.SessionId);
        childState.SuppressTransportEvents = true;

        var collector = CreateCollector(parentState, context, definition.Name, toolCallId);
        childState.EventObserver = collector.ObserveAsync;
        childState.ReplaceParameters(childParameters);

        // S-308：登记一条与父 run 生命周期无关的停止句柄。父 run 结束时会 dispose 下面那个
        // 取消联动注册 —— 那是唯一原有的取消通路，而 background 的全部价值恰恰是「活得比父
        // run 长」，于是孤儿无路可停。这条登记就是补上那条路（SubAgentStop / 渲染端停止按钮）。
        SubAgentRunControl.Register(toolCallId, childState);

        // Register parent cancellation → child cancellation. SA-2: keep the
        // registration and dispose it in the background task's finally — a
        // dropped registration leaves the callback on the parent token after
        // the child state is disposed, and a later parent cancel would call
        // Cancel() on a disposed CTS (ObjectDisposedException inside the
        // cancellation callback).
        var cancellationRegistration = parentState.CancellationToken.Register(
            static state => ((AgentRuntimeRunState)state!).Cancel("parent"),
            childState);

        // Fire-and-forget: run the child loop on a background task
        _ = Task.Run(async () =>
        {
            try
            {
                using var concurrencyLease = await AcquireSubAgentSlotAsync(
                    definition, toolCallId, input, parentState, context,
                    childState.CancellationToken, isBackground: true);
                await AgentLoop.ExecuteLoopAsync(childParameters, childState, context);

                // AgentLoop 的取消出口是正常 return（内部已经发过 loop_end），不会抛
                // OperationCanceledException —— 只靠 catch 会把用户停止误判成成功。
                if (childState.IsCancellationRequested)
                {
                    await CompleteBackgroundCancellationAsync(
                        parentState, childState, context, definition, toolCallId, description, collector);
                    return;
                }

                // Update progress before completing
                BackgroundSubAgentRegistry.UpdateProgress(
                    toolCallId, collector.ToolCallCount, collector.Iterations,
                    BuildToolCallEntries(collector.ToolCallSummaries));

                var output = collector.GetFinalOutput();
                var reportProduced = !string.IsNullOrWhiteSpace(output);
                if (!reportProduced)
                    output = "Sub-agent completed but produced no output.";

                // S-36: 后台子 agent 的流式转发同样绑在父 run 的 transport 上，父 run 一死
                // 就断；这里落库的是完整报告，主会话与界面重启后都从它取值。
                if (reportProduced)
                {
                    SubAgentReportStore.SaveFinalOutput(
                        toolCallId, parentState.SessionId, definition.Name, output,
                        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), success: true);
                }

                BackgroundSubAgentRegistry.Complete(
                    toolCallId, output, collector.ToolCallCount, collector.Iterations,
                    BuildToolCallEntries(collector.ToolCallSummaries));

                // T-629：成功 / 取消 / 失败三条路径共用 DeliverBackgroundNotification ——
                // 父 run 还活着就进它的消息队列，队列已关（父 run 收尾）就缓冲到会话上，
                // 由渲染端带着报告唤醒主 agent。以前只有这里写了投递，另外两条路径
                // 只 emit 事件 + 一行日志，主 agent 那头什么都收不到。
                //
                // T-654：必须先投递再 emit sub_agent_end。渲染端收到事件就会挂起唤醒并
                // 立即（store 订阅）触发一次 drain；反过来做会撞上「drain 读时缓冲还没写」
                // 的竞态 —— dev 实测 count=0，2ms 后缓冲才写入，报告就永远躺着。
                DeliverBackgroundNotification(
                    parentState, toolCallId,
                    BuildSubAgentCompletionMessage(
                        toolCallId, definition.Name, description, output, collector),
                    "completion");

                // Emit sub_agent_end so the frontend updates the card
                var resultJson = BuildResultJson(
                    definition.Name, toolCallId, output, true, childState.StopReason,
                    collector.ToolCallCount, collector.Iterations, reportProduced);

                await TryEmitBackgroundSubAgentEndAsync(
                    parentState, context, toolCallId,
                    new AgentRuntimeStreamEvent(
                        "sub_agent_end",
                        SubAgentName: definition.Name,
                        ToolUseId: toolCallId,
                        Result: resultJson));

                WorkerLog.Info(
                    $"background sub-agent completed parentRunId={parentState.RunId} " +
                    $"toolUseId={toolCallId} agent={definition.Name} " +
                    $"outputLen={output.Length} toolCalls={collector.ToolCallCount} " +
                    $"iterations={collector.Iterations}");
            }
            catch (OperationCanceledException) when (childState.IsCancellationRequested)
            {
                await CompleteBackgroundCancellationAsync(
                    parentState, childState, context, definition, toolCallId, description, collector);
            }
            catch (Exception ex)
            {
                BackgroundSubAgentRegistry.Fail(
                    toolCallId, ex.Message, collector.ToolCallCount, collector.Iterations,
                    BuildToolCallEntries(collector.ToolCallSummaries));

                // T-629：失败同样要叫醒主会话 —— 摘要里带异常类型与消息（网络类带
                // statusCode），让它知道是「基础设施挂了」还是「工具本身失败」。
                // T-654：先写通知缓冲再发 sub_agent_end（原因见成功路径）。
                DeliverSubAgentOutcome(
                    parentState, childState, toolCallId, definition.Name, description, collector,
                    AgentLoopEndReasons.Error,
                    $"子 agent 执行失败：{DescribeExceptionForNotification(ex)}", "failure");

                await TryEmitBackgroundSubAgentEndAsync(
                    parentState, context, toolCallId,
                    new AgentRuntimeStreamEvent(
                        "sub_agent_end",
                        SubAgentName: definition.Name,
                        ToolUseId: toolCallId,
                        Result: BuildResultJson(
                            definition.Name, toolCallId, $"子 agent 执行失败：{ex.Message}",
                            false, "error", collector.ToolCallCount, collector.Iterations,
                            reportSubmitted: false)));

                // T-629：以前这里只打 ex.Message，堆栈全丢，拿到通知也判不出死在哪。
                WorkerLog.Warn(
                    $"background sub-agent failed parentRunId={parentState.RunId} " +
                    $"toolUseId={toolCallId} error={ex}");
            }
            finally
            {
                // SA-2: detach the parent-cancellation callback before the
                // child state dies (see registration comment above).
                try { cancellationRegistration.Dispose(); } catch { }
                // S-308：停止句柄必须在 state.Dispose() **之前**注销 —— 之后再 Cancel 会被
                // AgentRuntimeRunState.Cancel 自己吞掉，一条「其实已经停了」的登记会被当成
                // 可停目标。顺序反了就是新一类状态与实际不符。
                SubAgentRunControl.Unregister(toolCallId);
                // The sub-agent conversation is isolated under its runId (see
                // AgentLoop); remove it so isolated conversations don't leak.
                SessionConversationManager.Remove($"__subagent__{childRunId}");
                childState.Dispose();
            }
        });

        // Return immediately with a placeholder result
        var placeholder =
            $"Background sub-agent started.\n" +
            $"  ID: {toolCallId}\n" +
            $"  Agent: {definition.Name}\n" +
            $"  Description: {description}\n" +
            $"The sub-agent is running in the background. Do not block, sleep, or poll for it.\n" +
            $"Continue with other work, or end your turn — when it finishes, its report is delivered to you automatically as a new message.\n" +
            $"Call SubAgentStatus only if you deliberately want a mid-flight progress check.";

        return Task.FromResult(new ToolResult(placeholder));
    }

    // ── Shared helpers ──

    private static async Task CompleteBackgroundCancellationAsync(
        AgentRuntimeRunState parentState,
        AgentRuntimeRunState childState,
        IWorkerRequestContext context,
        SubAgentDefinition definition,
        string toolCallId,
        string description,
        SubAgentRunCollector collector)
    {
        BackgroundSubAgentRegistry.MarkCancelled(toolCallId);

        // T-629：取消也算「没成功」，一样要叫醒主会话并带上原因
        // （用户按了停止 / 父 run 收尾 / 撞轮次上限），否则主 agent 只能干等。
        // T-654：先写通知缓冲再发 sub_agent_end（原因见成功路径）。
        DeliverSubAgentOutcome(
            parentState, childState, toolCallId, definition.Name, description, collector,
            AgentLoopEndReasons.Aborted, "子 agent 已取消。", "cancellation");

        await TryEmitBackgroundSubAgentEndAsync(
            parentState, context, toolCallId,
            new AgentRuntimeStreamEvent(
                "sub_agent_end",
                SubAgentName: definition.Name,
                ToolUseId: toolCallId,
                Result: BuildResultJson(
                    definition.Name, toolCallId, "子 agent 已取消。",
                    false, "cancelled", collector.ToolCallCount, collector.Iterations,
                    reportSubmitted: false)));

        WorkerLog.Info(
            $"background sub-agent cancelled parentRunId={parentState.RunId} " +
            $"toolUseId={toolCallId} reason={childState.StopReason ?? childState.CancelReason ?? "unknown"}");
    }

    /// <summary>
    /// 后台终态事件的界面侧发射：父 run 已收尾时 transport 可能已失效，发射失败只能记日志，
    /// 不能让外层 catch 把已经成功的子 agent 改写成失败、或吞掉给主会话的回执。
    /// </summary>
    private static async Task TryEmitBackgroundSubAgentEndAsync(
        AgentRuntimeRunState parentState,
        IWorkerRequestContext context,
        string toolCallId,
        AgentRuntimeStreamEvent streamEvent)
    {
        try
        {
            await AgentRuntimeTools.EmitAsync(parentState, context, streamEvent);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn(
                $"background sub-agent end event emit failed parentRunId={parentState.RunId} " +
                $"toolUseId={toolCallId} error={ex.GetType().Name}: {ex.Message}");
        }
    }


    private static JsonElement BuildSubAgentCompletionMessage(
        string toolUseId,
        string agentName,
        string description,
        string output,
        SubAgentRunCollector collector)
    {
        var toolCallSummary = BuildToolCallSummary(collector.ToolCallSummaries);
        var fullReport = string.IsNullOrEmpty(toolCallSummary)
            ? output
            : output + "\n\n" + toolCallSummary;

        var notificationText =
            $"[Background Sub-Agent Completed]\n" +
            $"  ID: {toolUseId}\n" +
            $"  Agent: {agentName}\n" +
            $"  Description: {description}\n" +
            $"  Tool calls: {collector.ToolCallCount}\n" +
            $"  Iterations: {collector.Iterations}\n\n" +
            $"Report:\n{fullReport}";

        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriteOptions))
        {
            writer.WriteStartObject();
            writer.WriteString("id", $"wc_bg_complete_{toolUseId}");
            writer.WriteString("role", "user");
            writer.WritePropertyName("content");
            writer.WriteStartArray();
            writer.WriteStartObject();
            writer.WriteString("type", "text");
            writer.WriteString("text", notificationText);
            writer.WriteEndObject();
            writer.WriteEndArray();
            writer.WriteNumber("createdAt", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            // T-708：回执消息种类（压缩/召回判据的主判据）。
            WriteWakeMessageMeta(writer, ContextCompression.MessageKindBackgroundWake);
            writer.WriteEndObject();
        }
        using var doc = JsonDocument.Parse(buffer.WrittenMemory);
        return doc.RootElement.Clone();
    }

    // ── Definition resolution ──
}
