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

internal static class PluginLlmProvider
{
    private const string Label = "plugin-llm";
    private const string StartMethod = "plugin-llm:start";
    private const string PullMethod = "plugin-llm:pull";
    private const string CancelMethod = "plugin-llm:cancel";

    /// <summary>取消回执的上限：收手通知不值得让中断流程多等一秒以上。</summary>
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

        var turn = new TurnAccumulator(startedAt);
        var page = await AgentRuntimeReverseRequests.RequestAsync(
            context, StartMethod, startParams, state.CancellationToken);
        var streamId = ReadStreamId(page);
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
            if (!finished)
            {
                await CancelAsync(context, streamId);
            }

            throw;
        }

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

    /// <summary>一条工具调用的拼装中间态。`arguments` 是逐块到的 JSON 文本。</summary>
    private sealed class ToolDraft(string id)
    {
        public string Id { get; } = id;
        public string Name { get; set; } = string.Empty;
        public StringBuilder Arguments { get; } = new();
    }

    /// <summary>
    /// 把 chunk 折成本轮结果，并顺手把「真流式」送到渲染层。
    ///
    /// 事件名与既有 provider 一致（`text_delta` / `thinking_delta` / `tool_use_args_delta` /
    /// `tool_use_streaming_start` / `tool_use_generated`），渲染层因此不需要为插件模型开新分支。
    /// </summary>
    private sealed class TurnAccumulator(long startedAt)
    {
        private readonly StreamSegmentBoundary _boundary = new();
        private readonly SortedDictionary<int, ToolDraft> _drafts = new();

        public StringBuilder Text { get; } = new();
        public StringBuilder Reasoning { get; } = new();
        public List<AgentRuntimeNativeToolCall> ToolCalls { get; } = [];
        public AgentRuntimeTokenUsage? Usage { get; private set; }
        public string StopReason { get; private set; } = "stop";
        public long? FirstTokenMs { get; private set; }

        public async Task HandleAsync(
            JsonElement chunk,
            AgentRuntimeRunState state,
            IWorkerRequestContext context)
        {
            var type = JsonHelpers.GetString(chunk, "type") ?? string.Empty;
            switch (type)
            {
                case "text-delta":
                    await AppendTextAsync(chunk, state, context);
                    break;
                case "reasoning-delta":
                    await AppendReasoningAsync(chunk, state, context);
                    break;
                case "tool-call-delta":
                    await AppendToolCallDeltaAsync(chunk, state, context);
                    break;
                case "block-end":
                    await CompleteToolBlockAsync(chunk, state, context);
                    break;
                case "usage":
                    Usage = ReadUsage(chunk) ?? Usage;
                    break;
                case "finish":
                    HandleFinish(chunk);
                    break;
                default:
                    // `block-start` 与将来新增的类型：不知道就不动状态。
                    // 半懂不懂地去猜，比什么都不做更容易把一轮对话拼歪。
                    break;
            }
        }

        public Task CloseAsync(AgentRuntimeRunState state, IWorkerRequestContext context)
        {
            return StreamSegmentBoundary.EmitAsync(state, context, _boundary.AtEnd());
        }

        private async Task AppendTextAsync(
            JsonElement chunk,
            AgentRuntimeRunState state,
            IWorkerRequestContext context)
        {
            var text = JsonHelpers.GetString(chunk, "text");
            if (string.IsNullOrEmpty(text))
            {
                return;
            }

            MarkFirstToken();
            await StreamSegmentBoundary.EmitAsync(
                state, context, _boundary.BeforeDelta(StreamSegmentBoundary.TextKind));
            Text.Append(text);
            await AgentRuntimeTools.EmitAsync(
                state, context, new AgentRuntimeStreamEvent("text_delta", Text: text));
        }

        private async Task AppendReasoningAsync(
            JsonElement chunk,
            AgentRuntimeRunState state,
            IWorkerRequestContext context)
        {
            var thinking = JsonHelpers.GetString(chunk, "text");
            if (string.IsNullOrEmpty(thinking))
            {
                return;
            }

            MarkFirstToken();
            await StreamSegmentBoundary.EmitAsync(
                state, context, _boundary.BeforeDelta(StreamSegmentBoundary.ThinkingKind));
            Reasoning.Append(thinking);
            await AgentRuntimeTools.EmitAsync(
                state, context, new AgentRuntimeStreamEvent("thinking_delta", Thinking: thinking));
        }

        private async Task AppendToolCallDeltaAsync(
            JsonElement chunk,
            AgentRuntimeRunState state,
            IWorkerRequestContext context)
        {
            var index = JsonHelpers.GetInt(chunk, "index", _drafts.Count);
            var id = JsonHelpers.GetString(chunk, "id") ?? string.Empty;
            var name = JsonHelpers.GetString(chunk, "name") ?? string.Empty;
            var argumentsDelta = JsonHelpers.GetString(chunk, "argumentsDelta") ?? string.Empty;

            if (!_drafts.TryGetValue(index, out var draft))
            {
                draft = new ToolDraft(id);
                _drafts[index] = draft;
                if (id.Length > 0)
                {
                    // 没有 id 的卡片渲染层无处挂 —— 这种情况等 block-end 里拿到完整块再说。
                    await AgentRuntimeTools.EmitAsync(
                        state, context,
                        new AgentRuntimeStreamEvent(
                            "tool_use_streaming_start",
                            ToolCallId: id,
                            ToolName: name));
                }
            }

            if (name.Length > 0)
            {
                draft.Name = name;
            }

            if (argumentsDelta.Length == 0)
            {
                return;
            }

            draft.Arguments.Append(argumentsDelta);
            if (draft.Id.Length > 0)
            {
                await AgentRuntimeTools.EmitAsync(
                    state, context,
                    new AgentRuntimeStreamEvent(
                        "tool_use_args_delta",
                        ToolCallId: draft.Id,
                        PartialInput: JsonSerializer.SerializeToElement(
                            argumentsDelta, WorkerJsonHelper.GetTypeInfo<string>())));
            }
        }

        /// <summary>
        /// `block-end` 才是一次工具调用「完整」的时刻：dsh 的 block 里带 `id` / `name` / `arguments`。
        /// 块信息优先于 delta 累积（块是权威），缺字段才回落到累积值。
        /// </summary>
        private async Task CompleteToolBlockAsync(
            JsonElement chunk,
            AgentRuntimeRunState state,
            IWorkerRequestContext context)
        {
            var index = JsonHelpers.GetInt(chunk, "index", -1);
            _drafts.TryGetValue(index, out var draft);
            var block = chunk.ValueKind == JsonValueKind.Object &&
                        chunk.TryGetProperty("block", out var raw) &&
                        raw.ValueKind == JsonValueKind.Object
                ? raw
                : default;

            var blockType = block.ValueKind == JsonValueKind.Object
                ? JsonHelpers.GetString(block, "type")
                : null;
            if (blockType is not null && blockType != "tool-call")
            {
                return;
            }

            var id = (block.ValueKind == JsonValueKind.Object ? JsonHelpers.GetString(block, "id") : null)
                     ?? draft?.Id
                     ?? string.Empty;
            if (id.Length == 0)
            {
                return;
            }

            var name = (block.ValueKind == JsonValueKind.Object ? JsonHelpers.GetString(block, "name") : null)
                       ?? draft?.Name
                       ?? string.Empty;
            if (name.Length == 0)
            {
                throw new InvalidOperationException($"插件模型的工具调用 {id} 没有名字，无法执行。");
            }

            var arguments = (block.ValueKind == JsonValueKind.Object
                                ? JsonHelpers.GetString(block, "arguments")
                                : null)
                            ?? draft?.Arguments.ToString()
                            ?? string.Empty;
            var input = ParseArguments(id, arguments);

            _drafts.Remove(index);
            ToolCalls.Add(new AgentRuntimeNativeToolCall(id, name, input));
            await AgentRuntimeTools.EmitAsync(
                state, context,
                new AgentRuntimeStreamEvent(
                    "tool_use_generated",
                    ToolCallId: id,
                    ToolName: name,
                    Input: input));
        }

        private void HandleFinish(JsonElement chunk)
        {
            var kind = JsonHelpers.GetString(chunk, "kind") ?? "stop";
            if (kind == "error")
            {
                throw new InvalidOperationException(
                    JsonHelpers.GetString(chunk, "error") ?? "插件模型流以 error 结束（没有错误详情）");
            }

            if (kind == "aborted")
            {
                throw new OperationCanceledException("插件模型流被中止。");
            }

            StopReason = kind == "length"
                ? "length"
                : ToolCalls.Count > 0
                    ? "tool_use"
                    : "stop";
        }

        /// <summary>
        /// 参数是模型吐的原始 JSON 文本。解析失败要原样报错 ——
        /// 当空对象继续，等于让模型无参调用一个需要参数的工具，再拿一句莫名其妙的工具错误去猜。
        /// </summary>
        private static JsonElement ParseArguments(string callId, string arguments)
        {
            var raw = string.IsNullOrWhiteSpace(arguments) ? "{}" : arguments;
            try
            {
                using var document = JsonDocument.Parse(raw);
                return document.RootElement.Clone();
            }
            catch (JsonException ex)
            {
                var preview = raw.Length <= 200 ? raw : raw[..200] + "…";
                throw new InvalidOperationException(
                    $"插件模型的工具调用 {callId} 参数不是合法 JSON：{preview}（{ex.Message}）",
                    ex);
            }
        }

        /// <summary>
        /// usage 只在 `input` / `output` 都给全时才认。缺一半就整个不报 ——
        /// 「输入 0、输出 12」这种补零数会把用量统计和成本估算一起算错。
        /// </summary>
        private static AgentRuntimeTokenUsage? ReadUsage(JsonElement chunk)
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

            return new AgentRuntimeTokenUsage(
                input.Value,
                output.Value,
                ReasoningTokens: JsonHelpers.GetIntNullable(usage, "reasoningTokens"),
                CacheReadTokens: JsonHelpers.GetIntNullable(usage, "cacheReadTokens"));
        }

        private void MarkFirstToken()
        {
            FirstTokenMs ??= AgentLoop.ElapsedMs(startedAt);
        }
    }
}
