using System.Buffers;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

public static partial class SubAgentExecutor
{
    // ── T-629：非成功路径的回执投递 ──

    /// <summary>
    /// 把一条子 agent 回执送到主会话：父 run 还活着就进它的消息队列（下一轮消费），
    /// 父 run 已收尾（队列关）就缓冲到会话上，由渲染端唤醒主 agent。
    ///
    /// 成功 / 取消 / 失败三条路径共用这里。以前只有成功路径写了这段，另外两条
    /// 只 emit 事件 —— emit 只是界面事件，主 agent 那侧什么都收不到。
    /// </summary>
    private static void DeliverBackgroundNotification(
        AgentRuntimeRunState parentState,
        string toolUseId,
        JsonElement notificationMsg,
        string kind)
    {
        var injected = false;
        try
        {
            injected = parentState.EnqueueMessages(
                WorkerJsonHelper.BuildJsonElement(w =>
                {
                    w.WriteStartObject();
                    w.WritePropertyName("messages");
                    w.WriteStartArray();
                    notificationMsg.WriteTo(w);
                    w.WriteEndArray();
                    w.WriteEndObject();
                })) > 0;
        }
        catch
        {
            // Parameters may already be disposed after run finalization.
        }

        if (injected)
        {
            return;
        }

        // Parent queue closed (run finalized) — keep the report for the session
        // so nothing is lost.
        BackgroundSubAgentNotifications.Add(parentState.SessionId, notificationMsg);
        WorkerLog.Info(
            $"background sub-agent {kind} buffered session={parentState.SessionId} " +
            $"toolUseId={toolUseId} (parent run already finalized)");
    }

    /// <summary>
    /// 非成功路径（取消 / 失败 / 撞轮次上限）的统一收尾：先落一条 success:false 的报告
    /// （不然重启后详情卡是空的），再用同一套投递叫醒主会话。
    /// </summary>
    private static void DeliverSubAgentOutcome(
        AgentRuntimeRunState parentState,
        AgentRuntimeRunState childState,
        string toolUseId,
        string agentName,
        string description,
        SubAgentRunCollector collector,
        string fallbackReason,
        string outcome,
        string kind)
    {
        try
        {
            var reason = ResolveSubAgentEndReason(childState, fallbackReason);

            SubAgentReportStore.SaveFinalOutput(
                toolUseId, parentState.SessionId, agentName, outcome,
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), success: false);

            DeliverBackgroundNotification(
                parentState, toolUseId,
                BuildSubAgentOutcomeMessage(
                    toolUseId, agentName, description, reason, outcome, collector),
                kind);
        }
        catch (Exception ex)
        {
            // 回执投递自己失败也不能把后台任务炸成 unobserved exception（SA-6 同一把尺子）。
            WorkerLog.Warn(
                $"background sub-agent {kind} notification failed " +
                $"toolUseId={toolUseId} error={ex.GetType().Name}: {ex.Message}");
        }
    }

    /// <summary>
    /// 结束原因只从仓内词表 <see cref="AgentLoopEndReasons"/> 里取，不自造新词。
    /// 先看 AgentLoop 落的 StopReason（正常跑完 / 撞轮次上限），再看取消原因
    /// （agent/cancel 传 "user"，父 run 收尾传 "parent"），都没有才用 fallback。
    /// </summary>
    private static string ResolveSubAgentEndReason(
        AgentRuntimeRunState childState,
        string fallbackReason)
    {
        // 先看 AgentLoop 落的 StopReason，再看 CancelReason。归一口径与
        // AgentLoop.cs:716-723 的 loop_end 完全一致：停止按钮留下的是 "user"
        // （RequestStop 直接塞 StopReason，agent/cancel 塞 CancelReason），
        // 父 run 收尾留下的是 "parent" —— 这两个都不是词表值，必须先映射。
        foreach (var raw in new[] { childState.StopReason, childState.CancelReason })
        {
            if (string.IsNullOrWhiteSpace(raw))
            {
                continue;
            }

            string? normalized = raw switch
            {
                "user" => AgentLoopEndReasons.UserCancelled,
                "parent" => AgentLoopEndReasons.Aborted,
                AgentLoopEndReasons.Aborted
                    when childState.CancelReason == "user" => AgentLoopEndReasons.UserCancelled,
                AgentLoopEndReasons.Completed
                    or AgentLoopEndReasons.MaxIterations
                    or AgentLoopEndReasons.Aborted
                    or AgentLoopEndReasons.UserCancelled
                    or AgentLoopEndReasons.Error => raw,
                _ => null,
            };

            if (normalized is not null)
            {
                return normalized;
            }
        }

        return fallbackReason;
    }

    /// <summary>
    /// 结束原因的展示层映射：数据（reason）照原值写进通知，人话只在这里加。
    /// </summary>
    private static (string Headline, string Label) DescribeEndReason(string reason) =>
        reason switch
        {
            AgentLoopEndReasons.UserCancelled =>
                ("Background Sub-Agent Cancelled", "用户取消"),
            AgentLoopEndReasons.Aborted =>
                ("Background Sub-Agent Cancelled", "被中止"),
            AgentLoopEndReasons.MaxIterations =>
                ("Background Sub-Agent Stopped", "达到轮次上限"),
            AgentLoopEndReasons.Completed =>
                ("Background Sub-Agent Stopped", "已结束"),
            _ =>
                ("Background Sub-Agent Failed", "执行出错"),
        };

    /// <summary>
    /// 非成功回执的信封。结构与成功路径那份保持一致（`  Agent: ` 这一行渲染端要解析），
    /// 只是 headline 换成真实结局、多一行 Reason，正文换成失败/取消摘要。
    /// </summary>
    private static JsonElement BuildSubAgentOutcomeMessage(
        string toolUseId,
        string agentName,
        string description,
        string reason,
        string outcome,
        SubAgentRunCollector collector)
    {
        var (headline, label) = DescribeEndReason(reason);
        var toolCallSummary = BuildToolCallSummary(collector.ToolCallSummaries);
        var outcomeBlock = string.IsNullOrEmpty(toolCallSummary)
            ? outcome
            : outcome + "\n\n" + toolCallSummary;

        var notificationText =
            $"[{headline}]\n" +
            $"  ID: {toolUseId}\n" +
            $"  Agent: {agentName}\n" +
            $"  Description: {description}\n" +
            $"  Reason: {reason}（{label}）\n" +
            $"  Tool calls: {collector.ToolCallCount}\n" +
            $"  Iterations: {collector.Iterations}\n\n" +
            $"{outcomeBlock}\n\n" +
            "子 agent 已经结束，不会再有后续结果送来；要结论就看上面这些，不要停下手上的活等它。";

        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriteOptions))
        {
            writer.WriteStartObject();
            writer.WriteString("id", $"wc_bg_outcome_{toolUseId}");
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

    /// <summary>
    /// T-708：C# 注入的回执 wire 消息挂上 <c>meta.messageKind</c> —— 与渲染端唤醒钩子写的
    /// 同一个字段（<c>session-wake.ts</c>），<c>ContextCompression.IsWakeMessage</c> 读它。
    /// </summary>
    private static void WriteWakeMessageMeta(Utf8JsonWriter writer, string messageKind)
    {
        writer.WritePropertyName("meta");
        writer.WriteStartObject();
        writer.WriteString("messageKind", messageKind);
        writer.WriteEndObject();
    }

    /// <summary>
    /// 异常摘要：类型 + 消息，网络类（<see cref="ProviderHttpException"/>）带上 statusCode。
    /// 这条文本会进主模型上下文，所以截断长度，完整堆栈去日志里看。
    /// </summary>
    private static string DescribeExceptionForNotification(Exception ex)
    {
        var summary = ex is ProviderHttpException http
            ? $"{ex.GetType().Name}(statusCode={http.StatusCode}): {ex.Message}"
            : $"{ex.GetType().Name}: {ex.Message}";

        const int limit = 500;
        return summary.Length <= limit ? summary : summary[..limit] + "…";
    }
}
