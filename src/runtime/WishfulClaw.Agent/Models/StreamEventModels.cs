using System.Text.Json;

namespace WishfulClaw.Agent;

/// <summary>
/// Stream envelope and event records sent to the renderer via MessagePack.
/// </summary>
public sealed record AgentRuntimeStreamEnvelope(
    int V,
    string RunId,
    string SessionId,
    long Seq,
    AgentRuntimeStreamEvent[] Events);

/// <summary>
/// Flat event record. Field names are camelCase to match the frontend codec.
/// The MessagePack encoder skips nulls, so additional fields can be added
/// without breaking the protocol.
/// </summary>
public sealed record AgentRuntimeStreamEvent(
    string Type,
    int? Iteration = null,
    string? Reason = null,
    string? StopReason = null,
    string? Text = null,
    string? Thinking = null,
    string? Message = null,
    string? Content = null,
    string? Provider = null,
    string? ErrorType = null,
    string? Details = null,
    string? StackTrace = null,
    string? ToolCallId = null,
    string? ToolName = null,
    JsonElement? PartialInput = null,
    AgentRuntimeToolUseBlock? ToolUseBlock = null,
    AgentRuntimeToolCallState? ToolCall = null,
    AgentRuntimeToolResult[]? ToolResults = null,
    AgentRuntimeRequestDebugInfo? DebugInfo = null,
    AgentRuntimeTokenUsage? Usage = null,
    AgentRuntimeRequestTiming? Timing = null,
    string? ProviderResponseId = null,
    string? OperationId = null,
    int? OriginalCount = null,
    int? NewCount = null,
    int? KeptMessageCount = null,
    // Context compression metadata (context_compression_started / context_compressed)
    string? Trigger = null,
    string? CompressionStatus = null,
    int? PreTokens = null,
    int? EstimatedNewTokens = null,
    bool? SummarizerFailed = null,
    int? MessagesSummarized = null,
    // S-269: why the summarizer fell back — "rate_limited" / "server_error" /
    // "timeout" / "context_overflow" / "empty_output" / "other". Null means it
    // succeeded. The renderer needs this to stop telling the user the summarizer
    // is unavailable when the channel is merely throttling us.
    string? SummarizerFailureReason = null,
    string? CompressionError = null,
    JsonElement[]? Messages = null,
    JsonElement[]? CompactArtifacts = null,
    string? ToolUseId = null,
    int? Attempt = null,
    int? MaxAttempts = null,
    int? DelayMs = null,
    int? StatusCode = null,
    // Sub-agent event fields
    string? SubAgentName = null,
    string? Report = null,
    string? Status = null,
    JsonElement? Input = null,
    JsonElement? PromptMessage = null,
    JsonElement? Result = null,
    // Session-cumulative cache tokens (carried on message_end events)
    int? SessionCacheHit = null,
    int? SessionCacheMiss = null,
    // Usage source: "executor", "subagent", "compaction", etc.
    string? UsageSource = null,
    // Memory recall visibility (memory_recall events)
    int? RecallCount = null,
    string[]? RecallHits = null,
    // S-299: how long this run took, carried on loop_end so the renderer can say
    // 「已跑 15 轮（42 分钟）」instead of a bare 「到了迭代上限」.
    int? ElapsedMs = null,
    // T-654：sub_agent_queued / sub_agent_start 显式声明后台 / 内联（Task 统一后台，
    // Goal 内部同步调用为内联）。渲染端不再猜入参；MessagePack 跳过 null，不破坏旧协议。
    bool? IsBackground = null);
