namespace WishfulClaw.Agent;

using System.Text.Json;

/// <summary>
/// Result types for AgentRuntime module endpoints (run/cancel/stop/append).
/// </summary>
public sealed record AgentRuntimeRunResult(bool Started, string RunId);

public sealed record AgentRuntimeCancelResult(bool Cancelled, string? RunId);

public sealed record AgentRuntimeStopResult(bool Stopped, string? RunId);

public sealed record AgentRuntimeAppendMessagesResult(bool Appended, string? RunId, int Count);

public sealed record AgentRuntimeDrainResult(bool Ok, List<JsonElement> Messages);

/// <summary>
/// T-595：运行中切权限档的回执。<c>UpdatedRuns</c> = 实际被改到的活动 run 数量；
/// 0 是正常结果（用户切档时那一轮可能刚好结束），不是错误。
/// </summary>
public sealed record AgentRuntimeUpdatePermissionResult(bool Ok, int UpdatedRuns, string? PermissionMode);
