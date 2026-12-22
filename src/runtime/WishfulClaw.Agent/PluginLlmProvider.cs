/*
 * T-498 刀 2b：C# 侧把「插件提供的模型」接进主会话。
 *
 * ## 为什么走反向请求而不是本进程直调
 *
 * adapter 活在 sidecar 的扩展容器里（每扩展一份 `LlmRuntime`），C# worker 看不见它。
 * worker 能做的反向请求只有 `agent/reverse-request`，所以这里按 2a 定的「拉取式流」：
 * `plugin-llm:start` 起一条流 → `plugin-llm:pull` 带 cursor 拉到 finished。
 *
 * ## 与既有 provider 的差别
 *
 * 别的 provider 自己是 HTTP 客户端，能直接读 SSE；这里的「网络」是反向请求，
 * 所以流式靠拉取，但 chunk 仍然是 adapter 真流出来的顺序，UI 看到的就是真流式。
 * 取消时补发一次 `plugin-llm:cancel`，否则 sidecar 那侧的队列要等 TTL 才释放。
 */

using System.Text;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

internal static partial class PluginLlmProvider
{
    private const string Label = "plugin-llm";
    private const string StartMethod = "plugin-llm:start";
    private const string PullMethod = "plugin-llm:pull";
    private const string CancelMethod = "plugin-llm:cancel";

    /// <summary>取消回执的上限：给 sidecar 留时间收手，但最多 5 秒 —— 用户中断不该无限等。</summary>
    private static readonly TimeSpan CancelTimeout = TimeSpan.FromSeconds(5);

    internal static async Task<AgentRuntimeProviderTurnResult> ExecuteTurnAsync(
        JsonElement parameters,
        JsonElement provider,
        List<AgentRuntimeChatMessage> conversation,
        IReadOnlyList<ToolDefinition> toolDefs,
        AgentRuntimeRunState state,
        IWorkerRequestContext context)
    {
        var startedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var pluginProvider = JsonHelpers.GetString(provider, "pluginProvider") ?? string.Empty;
        if (string.IsNullOrWhiteSpace(pluginProvider))
        {
            throw new InvalidOperationException(
                "插件模型 provider 缺 pluginProvider（提供模型的那个 dsh provider id）。");
        }

        var model = JsonHelpers.GetString(provider, "model") ?? string.Empty;
        if (string.IsNullOrWhiteSpace(model))
        {
            throw new InvalidOperationException("插件模型 provider 缺 model。");
        }

        var startParams = PluginLlmWire.BuildStartParams(
            pluginProvider,
            model,
            PluginLlmWire.BuildMessages(conversation),
            PluginLlmWire.CollectSystem(conversation),
            toolDefs,
            JsonHelpers.GetIntNullable(provider, "maxTokens"),
            JsonHelpers.GetDoubleNullable(provider, "temperature"));

        var page = await AgentRuntimeReverseRequests.RequestAsync(
            context, StartMethod, startParams, state.CancellationToken);
        var streamId = ReadStreamId(page);
        var turn = new TurnAccumulator(startedAt, streamId);
        var finished = false;

        try
        {
            var cursor = 0;
            while (true)
            {
                EnsureSuccess(page, PullMethod);
                foreach (var chunk in PluginLlmWire.ReadChunks(page))
                {
                    await turn.HandleAsync(chunk, state, context);
                }

                cursor = JsonHelpers.GetInt(page, "nextCursor", cursor);
                if (JsonHelpers.GetBool(page, "finished", false))
                {
                    finished = true;
                    break;
                }

                page = await AgentRuntimeReverseRequests.RequestAsync(
                    context,
                    PullMethod,
                    PluginLlmWire.BuildPullParams(streamId, cursor),
                    state.CancellationToken);
            }
        }
        catch (OperationCanceledException)
        {
            // 用户中断 / 会话切走。不发这一句，sidecar 的队列要等 TTL 才释放 ——
            // 期间 adapter 还在往队列里写，白烧一轮 token。
            turn.WarnUsageMissingOnce("cancelled");
            if (!finished)
            {
                await CancelAsync(context, streamId);
            }

            throw;
        }
        catch (Exception)
        {
            // T-659：finish error 等失败路径也不静默 —— 只留一条 usage 缺失告警，异常原样抛出。
            turn.WarnUsageMissingOnce("failed");
            throw;
        }

        turn.WarnUsageMissingOnce("completed");
        await turn.CloseAsync(state, context);

        var totalMs = AgentLoop.ElapsedMs(startedAt);
        var assistantText = turn.Text.ToString();
        var reasoningContent = turn.Reasoning.Length > 0 ? turn.Reasoning.ToString() : null;
        AgentLoop.EnsureProviderTurnHasOutput(
            Label,
            turn.StopReason,
            assistantText,
            reasoningContent,
            turn.ToolCalls,
            turn.Usage,
            totalMs);

        var emitUsage = turn.Usage is { } usage ? usage with { UsageSource = state.UsageSource } : null;
        await AgentRuntimeTools.EmitAsync(
            state, context,
            new AgentRuntimeStreamEvent(
                "message_end",
                StopReason: turn.StopReason,
                Usage: emitUsage,
                Timing: new AgentRuntimeRequestTiming(
                    totalMs,
                    turn.FirstTokenMs,
                    AgentLoop.ComputeTps(emitUsage?.OutputTokens ?? 0, turn.FirstTokenMs, totalMs))));

        var assistantToolUses = turn.ToolCalls
            .Select(call => new AgentRuntimeChatToolUse(call.Id, call.Name, call.Input, call.ExtraContent))
            .ToList();

        return new AgentRuntimeProviderTurnResult(
            new AgentRuntimeChatMessage(
                "assistant",
                assistantText,
                assistantToolUses,
                [],
                ReasoningContent: reasoningContent),
            turn.ToolCalls,
            turn.StopReason,
            turn.Usage);
    }

    /// <summary>
    /// T-659：把 usage chunk 折成 <see cref="AgentRuntimeTokenUsage"/>。
    ///
    /// usage 只在 `input` / `output` 都给全时才认。缺一半就整个不报 ——
    /// 「输入 0、输出 12」这种补零数会把用量统计和成本估算一起算错。
    ///
    /// 插件协议（dsh）里 `inputTokens` 与 `cacheReadTokens` / `cacheWriteTokens` 是 disjoint 的：
    /// 上下文压力 `ContextTokens` 取三者之和（缺省按 0 计）；不填 `ContextTokens`，
    /// AgentLoop 就不会刷新 `lastInputTokens`，自动上下文压缩永远不会触发。
    /// </summary>
    internal static AgentRuntimeTokenUsage? ReadUsage(JsonElement chunk)
    {
        if (!chunk.TryGetProperty("usage", out var usage) || usage.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        var input = JsonHelpers.GetIntNullable(usage, "inputTokens")
                    ?? JsonHelpers.GetIntNullable(usage, "promptTokens");
        var output = JsonHelpers.GetIntNullable(usage, "outputTokens")
                     ?? JsonHelpers.GetIntNullable(usage, "completionTokens");
        if (input is null || output is null)
        {
            return null;
        }

        var cacheRead = JsonHelpers.GetIntNullable(usage, "cacheReadTokens");
        var cacheWrite = JsonHelpers.GetIntNullable(usage, "cacheWriteTokens");
        return new AgentRuntimeTokenUsage(
            input.Value,
            output.Value,
            ReasoningTokens: JsonHelpers.GetIntNullable(usage, "reasoningTokens"),
            CacheReadTokens: cacheRead,
            ContextTokens: input.Value + (cacheRead ?? 0) + (cacheWrite ?? 0),
            CacheCreationTokens: cacheWrite);
    }

    private static string ReadStreamId(JsonElement page)
    {
        if (!JsonHelpers.GetBool(page, "success", false))
        {
            throw new InvalidOperationException(
                JsonHelpers.GetString(page, "error") ?? "plugin-llm/start 失败（sidecar 没给原因）");
        }

        var streamId = JsonHelpers.GetString(page, "streamId") ?? string.Empty;
        if (streamId.Length == 0)
        {
            throw new InvalidOperationException("plugin-llm/start 返回成功却没给 streamId");
        }

        return streamId;
    }

    private static void EnsureSuccess(JsonElement page, string method)
    {
        if (JsonHelpers.GetBool(page, "success", false))
        {
            return;
        }

        throw new InvalidOperationException(
            JsonHelpers.GetString(page, "error") ?? $"{method} 失败（sidecar 没给原因）");
    }

    private static async Task CancelAsync(IWorkerRequestContext context, string streamId)
    {
        try
        {
            await AgentRuntimeReverseRequests.RequestAsync(
                context,
                CancelMethod,
                PluginLlmWire.BuildCancelParams(streamId),
                CancellationToken.None,
                CancelTimeout);
        }
        catch (Exception ex)
        {
            // 释放失败不该盖掉用户的中断意图：主流程已经按取消结束，这里只留痕。
            WorkerLog.Warn(
                $"plugin-llm cancel failed streamId={streamId} error={ex.GetType().Name}: {ex.Message}");
        }
    }

    /// <summary>
    /// T-659：无工具的纯文本单次调用（摘要器用）。走与对话相同的 `plugin-llm:start/pull`
    /// 反向请求流；只拼 `text-delta`，忽略工具调用与 reasoning，流以 error/aborted 结束时抛错。
    /// 超时由调用方的 cancellationToken 传入，这里在失败时补发 `plugin-llm:cancel` 释放 sidecar 队列。
    /// </summary>
    internal static async Task<string> CompleteTextAsync(
        JsonElement provider,
        IReadOnlyList<PluginLlmWire.WireMessage> messages,
        string system,
        int maxTokens,
        IWorkerRequestContext context,
        CancellationToken cancellationToken,
        Func<string, ValueTask>? onDelta = null)
    {
        var pluginProvider = JsonHelpers.GetString(provider, "pluginProvider") ?? string.Empty;
        if (string.IsNullOrWhiteSpace(pluginProvider))
        {
            throw new InvalidOperationException(
                "插件模型 provider 缺 pluginProvider（提供模型的那个 dsh provider id）。");
        }

        var model = JsonHelpers.GetString(provider, "model") ?? string.Empty;
        if (string.IsNullOrWhiteSpace(model))
        {
            throw new InvalidOperationException("插件模型 provider 缺 model。");
        }

        var startParams = PluginLlmWire.BuildStartParams(
            pluginProvider,
            model,
            messages,
            system,
            [],
            maxTokens,
            null);

        var page = await AgentRuntimeReverseRequests.RequestAsync(
            context, StartMethod, startParams, cancellationToken);
        var streamId = ReadStreamId(page);
        var text = new StringBuilder();
        var finished = false;

        try
        {
            var cursor = 0;
            while (true)
            {
                EnsureSuccess(page, PullMethod);
                foreach (var chunk in PluginLlmWire.ReadChunks(page))
                {
                    var type = JsonHelpers.GetString(chunk, "type") ?? string.Empty;
                    switch (type)
                    {
                        case "text-delta":
                            var delta = JsonHelpers.GetString(chunk, "text");
                            if (!string.IsNullOrEmpty(delta))
                            {
                                text.Append(delta);
                                if (onDelta is not null)
                                {
                                    await onDelta(delta);
                                }
                            }
                            break;
                        case "finish":
                            var kind = JsonHelpers.GetString(chunk, "kind") ?? "stop";
                            if (kind == "error")
                            {
                                throw new InvalidOperationException(
                                    JsonHelpers.GetString(chunk, "error")
                                    ?? "插件模型摘要流以 error 结束（没有错误详情）");
                            }
                            if (kind == "aborted")
                            {
                                throw new InvalidOperationException("插件模型摘要流被中止。");
                            }
                            break;
                    }
                }

                cursor = JsonHelpers.GetInt(page, "nextCursor", cursor);
                if (JsonHelpers.GetBool(page, "finished", false))
                {
                    finished = true;
                    break;
                }

                page = await AgentRuntimeReverseRequests.RequestAsync(
                    context,
                    PullMethod,
                    PluginLlmWire.BuildPullParams(streamId, cursor),
                    cancellationToken);
            }
        }
        catch (OperationCanceledException)
        {
            if (!finished)
            {
                await CancelAsync(context, streamId);
            }
            throw;
        }
        catch (Exception)
        {
            if (!finished)
            {
                await CancelAsync(context, streamId);
            }
            throw;
        }

        return text.ToString();
    }

}
