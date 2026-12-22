using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;

namespace WishfulClaw.GoalRegressionTests;

internal static partial class Program
{
    private static async Task RunSubAgentConcurrencySuiteAsync()
    {
        SubAgentConcurrencyLimiter.Configure(2);
        var queuedNotifications = new List<int>();
        var first = await AcquireSubAgentAsync(queuedNotifications: queuedNotifications);
        var second = await AcquireSubAgentAsync(queuedNotifications: queuedNotifications);
        Assert(queuedNotifications.Count == 0,
            "sub-agent limiter does not report queued while a slot is free");
        var queuedOrder = new List<int>();
        var gates = new[]
        {
            NewGate(),
            NewGate(),
            NewGate()
        };

        var waiters = new[]
        {
            QueueWaiterAsync(1, queuedOrder, gates[0].Task, queuedNotifications),
            QueueWaiterAsync(2, queuedOrder, gates[1].Task, queuedNotifications),
            QueueWaiterAsync(3, queuedOrder, gates[2].Task, queuedNotifications)
        };

        await Task.Delay(25);
        Assert(queuedOrder.Count == 0,
            "sub-agent limiter queues work after global capacity is full");
        AssertEqual(3, queuedNotifications.Count,
            "sub-agent limiter reports queued exactly once per queued waiter");

        SubAgentConcurrencyLimiter.Configure(1);
        first.Dispose();
        await Task.Delay(25);
        Assert(queuedOrder.Count == 0,
            "lowering global capacity does not preempt existing leases or over-admit queued work");

        second.Dispose();
        await WaitForCountAsync(queuedOrder, 1);
        AssertEqual(1, queuedOrder[0], "sub-agent limiter preserves FIFO order after capacity reduction");

        using var cancellation = new CancellationTokenSource();
        var cancelledNotifications = new List<int>();
        var cancelled = AcquireSubAgentAsync(cancellation.Token, cancelledNotifications);
        cancellation.Cancel();
        await AssertCanceledAsync(cancelled);
        AssertEqual(1, cancelledNotifications.Count,
            "a waiter that joined the queue reports queued before it is cancelled");

        SubAgentConcurrencyLimiter.Configure(2);
        await WaitForCountAsync(queuedOrder, 2);
        AssertEqual(2, queuedOrder[1], "raising global capacity pumps the next FIFO waiter");

        gates[0].SetResult(true);
        await WaitForCountAsync(queuedOrder, 3);
        AssertEqual(3, queuedOrder[2], "released lease admits the remaining FIFO waiter");

        gates[1].SetResult(true);
        gates[2].SetResult(true);
        await Task.WhenAll(waiters);
        AssertEqual(3, queuedOrder.Count, "sub-agent limiter releases every queued waiter");

        await AssertQueuedPrecedesLeaseAsync();
        await AssertBackgroundCancellationOutcomeAsync(parentQueueClosed: false);
        await AssertBackgroundCancellationOutcomeAsync(parentQueueClosed: true);
        await AssertBackgroundFailureOutcomeAsync();
    }

    // T-654：失败路径同样先写通知缓冲再发 sub_agent_end。这里用不支持的 provider 类型，
    // 让子 agent 在进入模型请求前立即抛异常（不用真的等网络重试），验证父 run 已收尾时
    // Failed 回执确实进了缓冲。
    private static async Task AssertBackgroundFailureOutcomeAsync()
    {
        var sessionId = $"background-failure-session-{Guid.NewGuid():N}";
        using var parentState = new AgentRuntimeRunState(
            $"background-failure-parent-{Guid.NewGuid():N}",
            sessionId);
        var parameters = WorkerJsonHelper.BuildJsonElement(writer =>
        {
            writer.WriteStartObject();
            writer.WritePropertyName("provider");
            writer.WriteStartObject();
            writer.WriteString("type", "unsupported-provider");
            writer.WriteString("apiKey", "test-key");
            writer.WriteString("model", "test-model");
            writer.WriteEndObject();
            writer.WriteEndObject();
        });
        parentState.ReplaceParameters(parameters);
        var input = WorkerJsonHelper.BuildJsonElement(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("description", "failure regression");
            writer.WriteString("prompt", "this request should fail");
            writer.WriteEndObject();
        });
        var toolCallId = $"background-failure-{Guid.NewGuid():N}";

        var placeholder = await SubAgentExecutor.ExecuteAsync(
            input, parameters, parentState, SilentRequestContext.Instance, toolCallId);
        Assert(!placeholder.IsError, "background failure regression dispatches a background sub-agent");
        Assert(parentState.TryCloseMessageQueueIfEmpty(),
            "background failure regression closes the parent queue before the child ends");

        BackgroundSubAgentRegistry.SubAgentRecord? record = null;
        for (var attempt = 0; attempt < 2000; attempt++)
        {
            record = BackgroundSubAgentRegistry.Get(toolCallId);
            if (record is not null && record.Status != BackgroundSubAgentRegistry.SubAgentRunStatus.Running)
                break;
            await Task.Delay(10);
        }

        AssertEqual(BackgroundSubAgentRegistry.SubAgentRunStatus.Failed, record?.Status,
            "unsupported provider lands the background sub-agent in Failed");
        // T-662：终态登记先于回执投递，不能拿「状态变了」当「回执到了」的信号。
        var notifications = await WaitForBackgroundNotificationAsync(
            () => BackgroundSubAgentNotifications.Drain(sessionId),
            "[Background Sub-Agent Failed]");
        Assert(notifications.Any(message =>
                message.GetRawText().Contains("[Background Sub-Agent Failed]", StringComparison.Ordinal)),
            "failed background sub-agent delivers a Failed receipt to the ended-parent buffer");
        Assert(notifications.Any(message =>
                message.GetRawText().Contains($"ID: {toolCallId}", StringComparison.Ordinal)),
            "failed background sub-agent receipt in the ended-parent buffer carries the toolUseId");
    }

    // T-654：后台子 agent 被停止时 AgentLoop 是正常 return（只发 loop_end，不抛异常），
    // 以前只靠 catch (OperationCanceledException) 会把它误判成成功并回一条 Completed 回执。
    // 父 run 收尾后报告走 BackgroundSubAgentNotifications 缓冲，同样必须有回执 —— 这正是
    // 「先 emit 后写缓冲」竞态暴露出来的那条路径（dev 实测 count=0，2ms 后缓冲才写）。
    private static async Task AssertBackgroundCancellationOutcomeAsync(bool parentQueueClosed)
    {
        var sessionId = $"background-cancel-session-{Guid.NewGuid():N}";
        using var parentState = new AgentRuntimeRunState(
            $"background-cancel-parent-{Guid.NewGuid():N}",
            sessionId);
        var parameters = WorkerJsonHelper.BuildJsonElement(writer =>
        {
            writer.WriteStartObject();
            writer.WritePropertyName("provider");
            writer.WriteStartObject();
            writer.WriteString("type", "openai-chat");
            writer.WriteString("apiKey", "test-key");
            writer.WriteString("model", "test-model");
            writer.WriteString("baseUrl", "http://127.0.0.1:1");
            writer.WriteEndObject();
            writer.WriteEndObject();
        });
        parentState.ReplaceParameters(parameters);
        var input = WorkerJsonHelper.BuildJsonElement(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("description", "cancel regression");
            writer.WriteString("prompt", "wait until stopped");
            writer.WriteEndObject();
        });
        var toolCallId = $"background-cancel-{Guid.NewGuid():N}";

        var placeholder = await SubAgentExecutor.ExecuteAsync(
            input, parameters, parentState, SilentRequestContext.Instance, toolCallId);
        Assert(!placeholder.IsError, "background cancel regression dispatches a background sub-agent");
        if (parentQueueClosed)
        {
            Assert(parentState.TryCloseMessageQueueIfEmpty(),
                "background cancel regression closes the parent queue before the child ends");
        }

        Assert(SubAgentRunControl.TryStop(toolCallId, "user"),
            "background cancel regression stops the registered child state");

        BackgroundSubAgentRegistry.SubAgentRecord? record = null;
        for (var attempt = 0; attempt < 400; attempt++)
        {
            record = BackgroundSubAgentRegistry.Get(toolCallId);
            if (record is not null && record.Status != BackgroundSubAgentRegistry.SubAgentRunStatus.Running)
                break;
            await Task.Delay(10);
        }

        AssertEqual(BackgroundSubAgentRegistry.SubAgentRunStatus.Cancelled, record?.Status,
            "stopped background sub-agent lands in Cancelled, not Completed");
        // T-662：状态先落终态、回执后投递，等回执出现再断言，不靠定时 sleep。
        var notifications = await WaitForBackgroundNotificationAsync(
            () => parentQueueClosed
                ? BackgroundSubAgentNotifications.Drain(sessionId)
                : parentState.DrainQueuedMessages(),
            "[Background Sub-Agent Cancelled]");
        var pathLabel = parentQueueClosed ? "ended-parent buffer" : "live parent queue";
        Assert(notifications.Any(message =>
                message.GetRawText().Contains("[Background Sub-Agent Cancelled]", StringComparison.Ordinal)),
            $"stopped background sub-agent delivers a Cancelled receipt to the {pathLabel}");
        Assert(notifications.Any(message =>
                message.GetRawText().Contains(AgentLoopEndReasons.UserCancelled, StringComparison.Ordinal)),
            $"stopped background sub-agent receipt in the {pathLabel} carries the user_cancelled reason");
    }

    // S-178 ordering contract: the queued notification must complete BEFORE the lease is
    // delivered, because the executor only emits sub_agent_start once AcquireAsync returns.
    // If this ever flips, the queued card would be built after start and stay stuck queued.
    private static async Task AssertQueuedPrecedesLeaseAsync()
    {
        SubAgentConcurrencyLimiter.Configure(1);
        var holder = await AcquireSubAgentAsync();
        var order = new List<string>();

        var waiter = Task.Run(async () =>
        {
            using var lease = await SubAgentConcurrencyLimiter.AcquireAsync(
                CancellationToken.None,
                onQueued: () =>
                {
                    lock (order)
                    {
                        order.Add("queued");
                    }

                    return Task.CompletedTask;
                });
            lock (order)
            {
                order.Add("lease");
            }
        });

        await WaitForCountAsync(order, 1);
        AssertEqual("queued", order[0], "onQueued fires while the caller is still waiting for a slot");

        holder.Dispose();
        await waiter;
        AssertEqual(2, order.Count, "the lease is delivered only once the queue is drained");
        AssertEqual("lease", order[1], "lease delivery follows the queued notification");

        // A token that is already cancelled never joins the queue, so it reports nothing.
        using var preCancelled = new CancellationTokenSource();
        preCancelled.Cancel();
        var preNotifications = new List<int>();
        var preCancelledTask = AcquireSubAgentAsync(preCancelled.Token, preNotifications);
        await AssertCanceledAsync(preCancelledTask);
        Assert(preNotifications.Count == 0, "a pre-cancelled acquire never reports queued");

        SubAgentConcurrencyLimiter.Configure(2);
    }

    private static async Task<IDisposable> AcquireSubAgentAsync(
        CancellationToken cancellationToken = default,
        List<int>? queuedNotifications = null)
    {
        return await SubAgentConcurrencyLimiter.AcquireAsync(
            cancellationToken,
            onQueued: queuedNotifications is null
                ? null
                : () =>
                {
                    lock (queuedNotifications)
                    {
                        queuedNotifications.Add(1);
                    }

                    return Task.CompletedTask;
                });
    }

    private static async Task QueueWaiterAsync(
        int id,
        List<int> order,
        Task releaseSignal,
        List<int> queuedNotifications)
    {
        using var lease = await AcquireSubAgentAsync(queuedNotifications: queuedNotifications);
        lock (order)
        {
            order.Add(id);
        }
        await releaseSignal;
    }

    private static TaskCompletionSource<bool> NewGate()
        => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static async Task WaitForCountAsync<T>(List<T> values, int count)
    {
        for (var attempt = 0; attempt < 100; attempt++)
        {
            lock (values)
            {
                if (values.Count >= count) return;
            }
            await Task.Delay(5);
        }
        throw new InvalidOperationException($"timed out waiting for {count} limiter waiter(s)");
    }

    private static async Task<List<JsonElement>> WaitForBackgroundNotificationAsync(
        Func<List<JsonElement>> drain,
        string marker,
        int timeoutMs = 5000)
    {
        var received = new List<JsonElement>();
        var deadline = Environment.TickCount64 + timeoutMs;
        while (true)
        {
            received.AddRange(drain());
            if (received.Any(message =>
                    message.GetRawText().Contains(marker, StringComparison.Ordinal)))
            {
                return received;
            }

            if (Environment.TickCount64 >= deadline)
            {
                return received;
            }

            await Task.Delay(10);
        }
    }

    private static async Task AssertCanceledAsync(Task<IDisposable> task)
    {
        try
        {
            await task;
        }
        catch (OperationCanceledException)
        {
            return;
        }

        throw new InvalidOperationException("expected cancelled sub-agent waiter");
    }
}
