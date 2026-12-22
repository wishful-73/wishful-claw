/*
 * T-659：插件模型流式 chunk → 本轮结果。
 *
 * 主流程（起流 / 拉取 / 取消 / usage 折算）在 PluginLlmProvider.cs；
 * 这里只负责把一条流里的 chunk 拼成正文、思考、工具调用与用量。
 */

using System.Text;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

internal static partial class PluginLlmProvider
{
    /// <summary>一条工具调用的拼装中间态。`arguments` 是逐块到的 JSON 文本。</summary>
    /// <remarks>
    /// `Id` 不能只读：首个 delta 不带 id（id 往往只在后面的 delta 或 block-end 才到）时，
    /// 后面的 delta 得能把它回填进来，并补发 `tool_use_streaming_start`。
    /// </remarks>
    private sealed class ToolDraft
    {
        public string Id { get; set; } = string.Empty;
        public string Name { get; set; } = string.Empty;
        public StringBuilder Arguments { get; } = new();
        public bool StartEmitted { get; set; }
    }

    /// <summary>
    /// 把 chunk 折成本轮结果，并顺手把「真流式」送到渲染层。
    ///
    /// 事件名与既有 provider 一致（`text_delta` / `thinking_delta` / `tool_use_args_delta` /
    /// `tool_use_streaming_start` / `tool_use_generated`），渲染层因此不需要为插件模型开新分支。
    /// </summary>
    private sealed class TurnAccumulator(long startedAt, string streamId)
    {
        private readonly StreamSegmentBoundary _boundary = new();
        private readonly SortedDictionary<int, ToolDraft> _drafts = new();
        private int _nextSyntheticIndex;
        private bool _usageWarningLogged;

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
                    Usage = PluginLlmProvider.ReadUsage(chunk) ?? Usage;
                    if (Usage is null
                        && chunk.TryGetProperty("usage", out var usageObject)
                        && usageObject.ValueKind == JsonValueKind.Object)
                    {
                        WarnUsageIncompleteOnce(usageObject);
                    }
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
            var index = JsonHelpers.GetIntNullable(chunk, "index") ?? AllocateSyntheticIndex();
            var id = JsonHelpers.GetString(chunk, "id") ?? string.Empty;
            var name = JsonHelpers.GetString(chunk, "name") ?? string.Empty;
            var argumentsDelta = JsonHelpers.GetString(chunk, "argumentsDelta") ?? string.Empty;

            if (!_drafts.TryGetValue(index, out var draft))
            {
                draft = new ToolDraft();
                _drafts[index] = draft;
            }

            if (id.Length > 0)
            {
                draft.Id = id;
            }

            if (name.Length > 0)
            {
                draft.Name = name;
            }

            if (!draft.StartEmitted && draft.Id.Length > 0)
            {
                draft.StartEmitted = true;
                // 没有 id 的卡片渲染层无处挂 —— 这种情况等拿到 id 时补发一次 start。
                await AgentRuntimeTools.EmitAsync(
                    state, context,
                    new AgentRuntimeStreamEvent(
                        "tool_use_streaming_start",
                        ToolCallId: draft.Id,
                        ToolName: draft.Name));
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
            var index = JsonHelpers.GetIntNullable(chunk, "index") ?? -1;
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
                WorkerLog.Warn(
                    $"plugin-llm tool block-end without id streamId={streamId} index={index} " +
                    "—— block 与草稿都没带 id，这条工具调用被丢弃");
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
        /// T-659：收到 usage chunk 却读不出完整 usage 时告警一次 —— 只记缺哪个字段，
        /// 不记数值、不补零（补零会把用量统计和成本估算一起算错）。
        /// </summary>
        private void WarnUsageIncompleteOnce(JsonElement usageObject)
        {
            if (_usageWarningLogged)
            {
                return;
            }

            _usageWarningLogged = true;
            var missingInput = JsonHelpers.GetIntNullable(usageObject, "inputTokens") is null
                && JsonHelpers.GetIntNullable(usageObject, "promptTokens") is null;
            var missingOutput = JsonHelpers.GetIntNullable(usageObject, "outputTokens") is null
                && JsonHelpers.GetIntNullable(usageObject, "completionTokens") is null;
            var missing = missingInput && missingOutput
                ? "input+output"
                : missingInput ? "input" : missingOutput ? "output" : "unknown";
            WorkerLog.Warn($"plugin-llm usage incomplete streamId={streamId} missing={missing}");
        }

        /// <summary>
        /// T-659：本轮结束仍没拿到可用 usage 时告警一次（outcome=completed/cancelled/failed），
        /// 覆盖成功、取消（用户中断 / finish aborted）与失败（finish error）三条退出路径。
        /// </summary>
        internal void WarnUsageMissingOnce(string outcome)
        {
            if (Usage is not null || _usageWarningLogged)
            {
                return;
            }

            _usageWarningLogged = true;
            WorkerLog.Warn($"plugin-llm usage missing streamId={streamId} outcome={outcome}");
        }

        private void MarkFirstToken()
        {
            FirstTokenMs ??= AgentLoop.ElapsedMs(startedAt);
        }

        /// <summary>
        /// 给缺 `index` 的 tool-call-delta 挑一个未占用的合成 key。
        /// 不能用 `_drafts.Count`：key 不连续时（已有 0、2，Count == 2）会并进已有的 2 号草稿，
        /// 两个工具调用被拼成一条。
        /// </summary>
        private int AllocateSyntheticIndex()
        {
            while (_drafts.ContainsKey(_nextSyntheticIndex)) _nextSyntheticIndex++;
            return _nextSyntheticIndex++;
        }
    }
}
