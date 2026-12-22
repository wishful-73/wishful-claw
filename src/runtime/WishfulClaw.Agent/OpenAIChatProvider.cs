using System.Buffers;
using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

/// <summary>
/// OpenAI-compatible chat provider (openai-chat protocol).
/// SSE streaming, reasoning_content support, tool call parsing.
/// </summary>
internal static partial class OpenAIChatProvider
{
    private static readonly HttpClient Http = WishfulClaw.Infrastructure.Http.WorkerHttpClientFactory.Create(
        timeout: Timeout.InfiniteTimeSpan,
        allowAutoRedirect: false);

    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static async Task<AgentRuntimeProviderTurnResult> ExecuteTurnAsync(
        JsonElement parameters,
        JsonElement provider,
        List<AgentRuntimeChatMessage> conversation,
        IReadOnlyList<ToolDefinition> toolDefs,
        AgentRuntimeRunState state,
        IWorkerRequestContext context)
    {
        var model = JsonHelpers.GetString(provider, "model") ?? string.Empty;
        var baseUrl = (JsonHelpers.GetString(provider, "baseUrl") ?? "https://api.openai.com/v1")
            .Trim()
            .TrimEnd('/');
        var url = $"{baseUrl}/chat/completions";

        // T-045（2026-11-05）：走字节版组包，全程不碰 UTF-16。
        // 原路径 `string body` + `StringContent(body, UTF8)` 等于
        // 「UTF-8 → UTF-16 → UTF-8」白来回一趟，会话里带十几张截图时是 12 MB 量级/轮。
        var bodyBuffer = BuildRequestBodyBuffer(parameters, provider, conversation, toolDefs, state);

        using var request = new HttpRequestMessage(HttpMethod.Post, url);
        // T-045：`ByteArrayContent` 直接吃 writer 里那段已写满的字节，零复制 ——
        // `StringContent` 内部要 `Encoding.GetBytes(string)`，又是一份全量新数组。
        request.Content = new ByteArrayContent(bodyBuffer.WrittenMemory.ToArray());
        request.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
        ApplyHeaders(request, provider, JsonHelpers.GetString(provider, "apiKey") ?? string.Empty, state.SessionId);

        var debugHeaders = BuildDebugHeaders(provider, state.SessionId, request);

        // Emit request_debug event
        //
        // T-049（2026-11-05）：原来这里传的是完整 `body`。会话里攒了二十张截图后
        // 它是十几 MB，而这条事件**每轮、每次重试**都发 —— 组包已经 5.13x 放大，
        // 再经 MessagePack → pipe → 壳重编码 → base64(4/3) → JSON，纯属白付带宽。
        // 渲染层 `debug-store.ts` 非 dev 模式本来就把 body 整个剥掉，没人需要全量。
        // 走 `RequestDebugBodyTrimmer`：结构化裁剪，面板拿到的仍是合法 JSON。
        //
        // 注意：调试载荷这里才转 string（`Trim` 要解析 JSON）。它与真正发出去的
        // 字节是同一份内容，只是这里多一次转码 —— 但它只有 2 KB 级别，可忽略。
        await AgentRuntimeTools.EmitAsync(
            state, context,
            new AgentRuntimeStreamEvent(
                "request_debug",
                DebugInfo: new AgentRuntimeRequestDebugInfo(
                    url, "POST", debugHeaders,
                    RequestDebugBodyTrimmer.Trim(System.Text.Encoding.UTF8.GetString(bodyBuffer.WrittenSpan)),
                    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                    JsonHelpers.GetString(provider, "providerId"),
                    JsonHelpers.GetString(provider, "providerBuiltinId"),
                    model)));

        var startedAt = Stopwatch.GetTimestamp();
        long? firstTokenMs = null;
        var estimatedOutputTokens = 0;
        AgentRuntimeTokenUsage? finalUsage = null;
        var finalStopReason = "stop";
        var assistantText = new StringBuilder();
        var reasoningContent = new StringBuilder();
        var reasoningDetails = new List<ReasoningDetailAccumulator>();
        var toolBuffers = new Dictionary<int, ToolCallBuffer>();
        var toolCalls = new List<AgentRuntimeNativeToolCall>();
        // S-142: per-attempt text/thinking block tracker — the boundary events it
        // emits are what keep the renderer from merging the two kinds out of order.
        var boundary = new StreamSegmentBoundary();
        // T-312: 拦正文里的协议标签。跨 chunk 存活，所以建在流读取之外。
        var leakFilter = new ProtocolLeakStreamFilter();
        string? nativeFinishReason = null;

        // Connection aborts (unstable upstreams, e.g. OpenRouter stealth routes)
        // surface as HttpRequestException. Convert to a retryable 502 when
        // nothing has been emitted yet, so ProviderRetryPolicy backs off.
        try
        {
            await ReadProviderStreamAsync(
                request, provider, state, context,
                toolBuffers, toolCalls, assistantText, reasoningContent, reasoningDetails,
                boundary,
                leakFilter,
                startedAt,
                value => firstTokenMs ??= value,
                value => estimatedOutputTokens += value,
                value => finalUsage = value,
                value => finalStopReason = value,
                value => nativeFinishReason = value);
        }
        // S-304: a stream that dies mid-flight does NOT throw HttpRequestException —
        // .NET raises HttpIOException (HttpRequestError.ResponseEnded, surfaced as
        // "net_http_invalid_response_premature_eof (ResponseEnded)"). The two types
        // are unrelated (HttpIOException derives from IOException), so the old catch
        // never fired and a single network blip killed the whole run.
        //
        // The "nothing emitted yet" guard is gone on purpose: a run that has been
        // working for twenty minutes must not die because the upstream dropped the
        // socket. Whatever already reached the UI stays there as an interrupted
        // segment; the retry re-runs this whole method, opens a fresh text block and
        // its output lands as a new segment. Nothing is duplicated or rewritten.
        catch (Exception ex) when (
            ProviderRetryPolicy.IsRetryableTransportError(ex) &&
            !state.CancellationToken.IsCancellationRequested)
        {
            // Close a thinking block the interrupted stream left open, so the
            // renderer stops showing it as still streaming.
            await StreamSegmentBoundary.EmitAsync(state, context, boundary.AtEnd());
            WorkerLog.Warn(
                $"openai-chat connection failure, retrying runId={state.RunId} " +
                $"emittedChars={assistantText.Length + reasoningContent.Length} " +
                $"completedToolCalls={toolCalls.Count} pendingToolBuffers={toolBuffers.Count} " +
                $"error={ex.GetBaseException().Message}");
            throw new ProviderHttpException(
                "OpenAI-compatible chat",
                HttpStatusCode.BadGateway,
                $"connection error: {ex.GetBaseException().Message}",
                retryAfter: null);
        }

        // ── T-312: 把模型写成文本的工具调用救回来 ──
        //
        // 模型偶尔不走原生 tool_calls 通道，而是把调用原样写进 content：
        //   <行动名称=read_terminal>
        //   <invoke name="Terminal"><parameter name="action">read</parameter></invoke>
        // AgentLoop 只看 turn.ToolCalls，正文里的调用它不认 ⇒ 这一轮按纯文本结束 ⇒
        // 工具从来没执行，agent 只能反复输出「我继续等」。所以这里必须**解析回真调用**，
        // 只剥离标签是不够的（那样标签藏起来了，工具照样不跑）。
        //
        // 先吐出过滤器扣着的尾巴：可能是判不准的普通文本，也可能是被截断的半截标签
        // （后者 Filter.Flush 已丢弃）。
        var leakTail = leakFilter.Flush();
        if (leakTail.Length > 0)
        {
            await StreamSegmentBoundary.EmitAsync(
                state, context,
                boundary.BeforeDelta(StreamSegmentBoundary.TextKind));
            await AgentRuntimeTools.EmitAsync(
                state, context,
                new AgentRuntimeStreamEvent("text_delta", Text: leakTail));
        }

        var rawAssistantText = assistantText.ToString();
        var leaked = ProtocolLeakParser.Extract(rawAssistantText);
        if (leaked.Leaked)
        {
            var providerStopReason = finalStopReason;
            assistantText.Clear();
            assistantText.Append(leaked.CleanText);

            foreach (var call in leaked.Calls)
            {
                var recovered = new AgentRuntimeNativeToolCall(
                    "call_leak_" + Guid.NewGuid().ToString("N")[..16],
                    call.Name,
                    ProtocolLeakParser.BuildArgumentsJson(call.Arguments));
                toolCalls.Add(recovered);

                // AgentLoop 自己不 emit tool_use 事件 —— 全仓只有 provider 层发。
                // 救回的调用不补这两个事件，UI 上就「工具跑了但没卡片」，等于半修。
                await AgentRuntimeTools.EmitAsync(
                    state, context,
                    new AgentRuntimeStreamEvent(
                        "tool_use_streaming_start",
                        ToolCallId: recovered.Id,
                        ToolName: recovered.Name));
                await AgentRuntimeTools.EmitAsync(
                    state, context,
                    new AgentRuntimeStreamEvent(
                        "tool_use_generated",
                        ToolCallId: recovered.Id,
                        ToolUseBlock: new AgentRuntimeToolUseBlock(
                            recovered.Id, recovered.Name, recovered.Input)));
            }

            // 救回来就等于这一轮实质上是工具调用轮。finish_reason 若还是 stop，
            // 下游会把它当「说完就完」，所以要跟着改。
            if (leaked.Calls.Count > 0)
            {
                finalStopReason = "tool_calls";
            }

            WorkerLog.Warn(
                $"openai-chat protocol leak recovered runId={state.RunId} model={model} " +
                $"recoveredCalls={leaked.Calls.Count} " +
                $"names=[{string.Join(",", leaked.Calls.Select(call => call.Name))}] " +
                $"cleanedTextLength={assistantText.Length} providerStopReason={providerStopReason}" +
                // recoveredCalls=0 是**最坏**那种：标签被剥了、但一个调用都没救回来 ⇒
                // AgentLoop 只看 turn.ToolCalls，这一轮按纯文本收尾 ⇒ 工具不跑、loop 直接停。
                // 光记数字看不出是哪种标签形态漏了，把原文尾巴留一份，下次换形立刻能定位。
                (leaked.Calls.Count == 0
                    ? $" rawTail=[{TruncateTail(rawAssistantText, 400)}]"
                    : string.Empty));
        }

        // Dump the raw provider response when the turn produced nothing usable,
        // so malformed/unexpected payloads are diagnosable from the log file.
        if (string.IsNullOrWhiteSpace(assistantText.ToString()) && toolCalls.Count == 0)
        {
            WorkerLog.Warn(
                $"openai-chat empty turn runId={state.RunId} model={model} " +
                $"stopReason={finalStopReason} nativeStopReason={nativeFinishReason ?? "<none>"} " +
                $"reasoningLength={reasoningContent.Length} " +
                $"reasoningDetails={reasoningDetails.Count} " +
                $"hasUsage={finalUsage is not null}");

            // OpenRouter masks upstream failures as finish_reason="stop" and
            // reports the real cause via native_finish_reason (e.g. network_error,
            // provider_error, timeout). Nothing was emitted to the UI yet, so
            // surface it as a retryable 502 and let ProviderRetryPolicy back off.
            if (IsUpstreamFailureReason(nativeFinishReason, finalStopReason))
            {
                WorkerLog.Warn(
                    $"openai-chat upstream failure, retrying runId={state.RunId} " +
                    $"native_finish_reason={nativeFinishReason}");
                throw new ProviderHttpException(
                    "OpenAI-compatible chat",
                    HttpStatusCode.BadGateway,
                    $"upstream native_finish_reason={nativeFinishReason}",
                    retryAfter: null);
            }
        }

        var totalMs = AgentLoop.ElapsedMs(startedAt);
        AgentLoop.EnsureProviderTurnHasOutput(
            "openai-chat",
            finalStopReason,
            assistantText.ToString(),
            reasoningContent.ToString(),
            toolCalls,
            finalUsage,
            totalMs);
        // Accumulate cache tokens and attach session-cumulative counters + usage source.
        var emitUsage = finalUsage;
        if (emitUsage is not null && state.SessionConversation is { } sessConv)
        {
            var cacheHit = emitUsage.CacheReadTokens ?? 0;
            var billableInput = emitUsage.BillableInputTokens
                ?? Math.Max(0, emitUsage.InputTokens - cacheHit);
            var cacheCreation = emitUsage.CacheCreationTokens ?? 0;
            var cacheMiss = billableInput + cacheCreation;
            sessConv.AccumulateCacheTokens(cacheHit, cacheMiss);
            emitUsage = emitUsage with
            {
                SessionCacheHitTokens = (int)sessConv.SessionCacheHit,
                SessionCacheMissTokens = (int)sessConv.SessionCacheMiss,
                UsageSource = state.UsageSource
            };
        }

        // S-142: the response stream is done — close a thinking block that never
        // switched to text, so the renderer marks it complete without waiting.
        await StreamSegmentBoundary.EmitAsync(state, context, boundary.AtEnd());

        await AgentRuntimeTools.EmitAsync(
            state, context,
            new AgentRuntimeStreamEvent(
                "message_end",
                StopReason: finalStopReason,
                Usage: emitUsage,
                Timing: new AgentRuntimeRequestTiming(
                    totalMs, firstTokenMs,
                    AgentLoop.ComputeTps(finalUsage?.OutputTokens ?? estimatedOutputTokens, firstTokenMs, totalMs))));

        var assistantToolUses = toolCalls
            .Select(call => new AgentRuntimeChatToolUse(call.Id, call.Name, call.Input, call.ExtraContent))
            .ToList();

        return new AgentRuntimeProviderTurnResult(
            new AgentRuntimeChatMessage(
                "assistant",
                assistantText.ToString(),
                assistantToolUses,
                [],
                ReasoningContent: reasoningContent.Length > 0 ? reasoningContent.ToString() : null,
                ReasoningDetails: reasoningDetails.Count > 0
                    ? AgentRuntimeProviderSupport.CreateArrayElement(
                        reasoningDetails.Select(acc => acc.ToJsonElement()))
                    : null),
            toolCalls,
            finalStopReason,
            finalUsage);
    }

    private static async Task ProcessJsonResponseAsync(
        string payload,
        List<AgentRuntimeNativeToolCall> completedToolCalls,
        StringBuilder assistantText,
        StringBuilder reasoningContent,
        List<ReasoningDetailAccumulator> reasoningDetails,
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        StreamSegmentBoundary boundary,
        long startedAt,
        Action<long> markFirstTokenMs,
        Action<int> addEstimatedOutputTokens,
        Action<AgentRuntimeTokenUsage> setUsage,
        Action<string> setStopReason)
    {
        using var document = JsonDocument.Parse(payload);
        var root = document.RootElement;

        if (root.TryGetProperty("usage", out var usageElement) &&
            TryReadUsage(usageElement, out var usage))
        {
            setUsage(usage);
        }

        var choice = TryGetFirstChoice(root);
        if (!choice.HasValue) return;

        var choiceValue = choice.Value;
        if (choiceValue.TryGetProperty("message", out var message) &&
            message.ValueKind == JsonValueKind.Object)
        {
            AppendReasoningDetails(message, reasoningDetails);
            var reasoning = AgentLoop.ReadString(message, "reasoning_content") ??
                AgentLoop.ReadString(message, "reasoning");
            // T-065（旧实现 S-319）：模型在不需要思考的轮次会返回纯空白的 reasoning_content。
            // 它既不显示也不构成语义边界，却会在渲染端建一个空 thinking 块、把连续工具调用切成多段。
            if (!string.IsNullOrWhiteSpace(reasoning))
            {
                reasoningContent.Append(reasoning);
                markFirstTokenMs(AgentLoop.ElapsedMs(startedAt));
                // S-142: boundary before the first delta of a thinking block.
                await StreamSegmentBoundary.EmitAsync(
                    state, context,
                    boundary.BeforeDelta(StreamSegmentBoundary.ThinkingKind));
                await AgentRuntimeTools.EmitAsync(
                    state, context,
                    new AgentRuntimeStreamEvent("thinking_delta", Thinking: reasoning));
            }

            var text = ReadMessageContentText(message);
            if (!string.IsNullOrEmpty(text))
            {
                markFirstTokenMs(AgentLoop.ElapsedMs(startedAt));
                addEstimatedOutputTokens(AgentLoop.EstimateTokenCount(text));

                // T-312: 非流式路径没有分片问题，正文到手就能处理干净 ——
                // 剥掉标签，并把写进正文的调用救回来（否则工具不执行）。
                var leakedInline = ProtocolLeakParser.Extract(text);
                assistantText.Append(leakedInline.CleanText);

                foreach (var call in leakedInline.Calls)
                {
                    var recovered = new AgentRuntimeNativeToolCall(
                        "call_leak_" + Guid.NewGuid().ToString("N")[..16],
                        call.Name,
                        ProtocolLeakParser.BuildArgumentsJson(call.Arguments));
                    completedToolCalls.Add(recovered);
                    await AgentRuntimeTools.EmitAsync(
                        state, context,
                        new AgentRuntimeStreamEvent(
                            "tool_use_streaming_start",
                            ToolCallId: recovered.Id,
                            ToolName: recovered.Name));
                    await AgentRuntimeTools.EmitAsync(
                        state, context,
                        new AgentRuntimeStreamEvent(
                            "tool_use_generated",
                            ToolCallId: recovered.Id,
                            ToolUseBlock: new AgentRuntimeToolUseBlock(
                                recovered.Id, recovered.Name, recovered.Input)));
                }

                if (leakedInline.Leaked)
                {
                    WorkerLog.Warn(
                        $"openai-chat protocol leak recovered (json) runId={state.RunId} " +
                        $"recoveredCalls={leakedInline.Calls.Count} " +
                        $"cleanedTextLength={leakedInline.CleanText.Length}" +
                        (leakedInline.Calls.Count == 0
                            ? $" rawTail=[{TruncateTail(text, 400)}]"
                            : string.Empty));
                }

                if (leakedInline.CleanText.Length > 0)
                {
                    // S-142: boundary before the first delta of a text block.
                    await StreamSegmentBoundary.EmitAsync(
                        state, context,
                        boundary.BeforeDelta(StreamSegmentBoundary.TextKind));
                    await AgentRuntimeTools.EmitAsync(
                        state, context,
                        new AgentRuntimeStreamEvent("text_delta", Text: leakedInline.CleanText));
                }
            }

            if (message.TryGetProperty("tool_calls", out var toolCallsElement) &&
                toolCallsElement.ValueKind == JsonValueKind.Array)
            {
                foreach (var toolCallElement in toolCallsElement.EnumerateArray())
                {
                    if (TryCreateCompletedToolCall(toolCallElement, out var toolCall))
                    {
                        completedToolCalls.Add(toolCall);
                        await AgentRuntimeTools.EmitAsync(
                            state, context,
                            new AgentRuntimeStreamEvent(
                                "tool_use_streaming_start",
                                ToolCallId: toolCall.Id,
                                ToolName: toolCall.Name));
                        await AgentRuntimeTools.EmitAsync(
                            state, context,
                            new AgentRuntimeStreamEvent(
                                "tool_use_generated",
                                ToolCallId: toolCall.Id,
                                ToolUseBlock: new AgentRuntimeToolUseBlock(toolCall.Id, toolCall.Name, toolCall.Input)));
                    }
                }
            }
        }

        setStopReason(AgentLoop.ReadString(choiceValue, "finish_reason") ?? "stop");
    }

    /// <summary>
    /// 日志用的一份正文尾巴（T-312）：换行压成 `⏎`、超长只留末尾。
    ///
    /// 只在「认出了泄漏标签、但一个调用都没救回来」时打 —— 那种轮次会按纯文本静默收尾，
    /// 现场只剩一行日志。没有原文样本，下次换一种标签形态又得从头查一遍。
    /// </summary>
    private static string TruncateTail(string text, int max)
    {
        if (string.IsNullOrEmpty(text))
        {
            return "<empty>";
        }

        var tail = text.Length <= max ? text : text[^max..];
        return tail
            .Replace("\r", string.Empty, StringComparison.Ordinal)
            .Replace("\n", "⏎", StringComparison.Ordinal);
    }
}
