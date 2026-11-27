/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Collections.Concurrent;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// Enables the native worker to send a request to the renderer (via the main process)
/// and await the response. The worker emits a "agent/reverse-request" event, and the
/// main process routes it (e.g. to the browser tool handler in the renderer). The
/// response comes back as a "agent/reverse-response" request.
/// Ported from WishfulClaw AgentRuntimeReverseRequests.
/// </summary>
public static class AgentRuntimeReverseRequests
{
    private static readonly ConcurrentDictionary<string, PendingReverseRequest> Pending = new(StringComparer.Ordinal);
    private static long nextId;

    internal static int PendingCount => Pending.Count;

    /// <summary>
    /// T-250（2026-11-11）：渲染层不回**必须有兜底**。
    ///
    /// 原实现只靠 <paramref name="cancellationToken"/> 兜底，但真正卡死的场景是
    /// 「pane 的 WebView2 进程整个崩掉」（T-247 ②）—— 那种情况下渲染层自己没了，
    /// 没有任何人会去取消 token，`pending.Task` 就永远挂着。兄弟看到的是工具
    /// 「一直在计时调用」，只能手动中断。
    ///
    /// 所以给**机器执行类**（browser / desktop / extension）留一个可选硬超时。
    /// **用户交互类绝对不能传** —— plan review、Goal 确认、全局任务派发都在等
    /// 兄弟本人点按钮，超时等于把人踢出对话。默认 `null`，保持原语义。
    /// </summary>
    public static async Task<JsonElement> RequestAsync(
        IWorkerRequestContext context,
        string method,
        JsonElement parameters,
        CancellationToken cancellationToken,
        TimeSpan? timeout = null)
    {
        var id = Interlocked.Increment(ref nextId).ToString(System.Globalization.CultureInfo.InvariantCulture);
        var pending = new PendingReverseRequest();
        if (!Pending.TryAdd(id, pending))
        {
            throw new InvalidOperationException($"Duplicate reverse request id: {id}");
        }

        using var registration = cancellationToken.Register(static state =>
        {
            var requestId = (string)state!;
            if (Pending.TryRemove(requestId, out var request))
            {
                request.TrySetCanceled();
            }
        }, id);

        try
        {
            await context.EmitEventAsync(
                "agent/reverse-request",
                new AgentRuntimeReverseRequestEnvelope(id, method, parameters),
                AgentRuntimeJsonContext.Default.AgentRuntimeReverseRequestEnvelope);
            var pendingTask = pending.Task;
            return timeout is { } limit
                ? await pendingTask.WaitAsync(limit, cancellationToken).ConfigureAwait(false)
                : await pendingTask.ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            // `finally` 里的 `Pending.TryRemove` 会顺手清掉条目；渲染层若在此之后
            // 才回复，`Complete` 找不到 id 会返回 `success: false` —— 幂等，可接受。
            WorkerLog.Warn(
                $"reverse request timeout id={id} method={method} limit={timeout?.TotalSeconds}s " +
                "—— 渲染层没有回复（pane 可能已崩），工具按失败返回 (T-250)");
            throw;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            try
            {
                await context.EmitEventIgnoringCancellationAsync(
                    "agent/reverse-cancel",
                    new AgentRuntimeReverseCancelEnvelope(id, method),
                    AgentRuntimeJsonContext.Default.AgentRuntimeReverseCancelEnvelope);
            }
            catch (Exception ex)
            {
                WorkerLog.Warn(
                    $"reverse cancel notification failed id={id} method={method} error={ex.GetType().Name}: {ex.Message}");
            }
            throw;
        }
        finally
        {
            Pending.TryRemove(id, out _);
        }
    }

    public static WorkerResponse Complete(JsonElement parameters)
    {
        var id = ReadId(parameters);
        if (string.IsNullOrEmpty(id) || !Pending.TryRemove(id, out var pending))
        {
            return WorkerResponse.Json(new AgentRuntimeReverseResponseResult(false), AgentRuntimeJsonContext.Default.AgentRuntimeReverseResponseResult);
        }

        var error = JsonHelpers.GetString(parameters, "error");
        if (!string.IsNullOrEmpty(error))
        {
            pending.TrySetException(new InvalidOperationException(error));
        }
        else if (parameters.ValueKind == JsonValueKind.Object &&
            parameters.TryGetProperty("result", out var result))
        {
            pending.TrySetResult(result.Clone());
        }
        else
        {
            pending.TrySetResult(CreateNullElement());
        }

        return WorkerResponse.Json(new AgentRuntimeReverseResponseResult(true), AgentRuntimeJsonContext.Default.AgentRuntimeReverseResponseResult);
    }

    private static string? ReadId(JsonElement parameters)
    {
        if (parameters.ValueKind != JsonValueKind.Object ||
            !parameters.TryGetProperty("id", out var id))
        {
            return null;
        }

        return id.ValueKind switch
        {
            JsonValueKind.String => id.GetString(),
            JsonValueKind.Number => id.GetRawText(),
            _ => null
        };
    }

    private static JsonElement CreateNullElement()
    {
        using var document = JsonDocument.Parse("null");
        return document.RootElement.Clone();
    }

    private sealed class PendingReverseRequest
    {
        private readonly TaskCompletionSource<JsonElement> source =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task<JsonElement> Task => source.Task;

        public void TrySetResult(JsonElement result)
        {
            source.TrySetResult(result);
        }

        public void TrySetException(Exception exception)
        {
            source.TrySetException(exception);
        }

        public void TrySetCanceled()
        {
            source.TrySetCanceled();
        }
    }
}

public sealed record AgentRuntimeReverseRequestEnvelope(string Id, string Method, JsonElement Params);
public sealed record AgentRuntimeReverseCancelEnvelope(string Id, string Method);
public sealed record AgentRuntimeReverseResponseResult(bool Ok);
