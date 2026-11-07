using System.Collections.Concurrent;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// GoalOrchestrator — manages the full lifecycle of a Goal execution.
/// Decomposes a goal into plans, spawns sub-agents to execute each plan serially,
/// collects results, and emits progress events.
///
/// Two-layer architecture:
/// - Orchestration layer (this class): LLM-based goal decomposition + plan management
/// - Execution layer (sub-agents): reuse AgentLoop + plan mode tools
///
/// Plans 4-6 will add: self-check evaluation, 429 backoff, interruptible.
/// </summary>
public static partial class GoalOrchestrator
{
    private static readonly ConcurrentDictionary<string, GoalContext> ActiveGoals = new(StringComparer.Ordinal);

    /// <summary>
    /// Pending goals awaiting user confirmation before the orchestrator starts.
    /// Holds the parameters needed to start the orchestration loop once confirmed.
    /// </summary>
    private static readonly ConcurrentDictionary<string, PendingGoal> PendingGoals = new(StringComparer.Ordinal);

    /// <summary>
    /// Check if a Goal is currently running.
    /// </summary>
    public static bool IsActive(string goalId)
    {
        return ActiveGoals.TryGetValue(goalId, out var goal) && goal.Status == GoalStatusValues.Active;
    }

    /// <summary>
    /// Get the active goal ID for a session, if one exists.
    /// Linear scan is fine here: ActiveGoals holds only live goals (a handful
    /// per process); an index would be over-engineering.
    /// </summary>
    public static string? GetActiveGoalId(string sessionId)
    {
        foreach (var kvp in ActiveGoals)
        {
            if (kvp.Value.SessionId == sessionId && kvp.Value.Status == GoalStatusValues.Active)
                return kvp.Key;
        }
        return null;
    }

    /// <summary>
    /// Get the current context for a running Goal.
    /// </summary>
    public static GoalContext? GetContext(string goalId)
    {
        return ActiveGoals.TryGetValue(goalId, out var goal) ? goal : null;
    }

    /// <summary>
    /// T-133（2026-11-07）：这个 `__goal__` 会话**此刻有没有正在跑的一轮**？
    ///
    /// 为什么需要这个查询 —— `SessionConversationManager.IsProtectedKey` 把 `__goal__`
    /// 整类设成「永不淘汰」，理由是「由执行器在结束时显式 Remove」。但执行器只在
    /// **终态**（complete / aborted）才 Remove：`GoalOrchestratorCompletion.cs:58/75`
    /// 的注释原文是「failed-but-active Goal 留在 ActiveGoals 以便 Resume」。
    /// 于是失败的 Goal 既不进终态、`__goal__` 会话也不被两条闸碰 —— 永久驻留，
    /// 而一条 `__goal__` 里压着整个 Goal 的 sub-agent 历史（工具输出、读过的文件、图片）。
    ///
    /// 修法：把「保护」从**整类**收窄成**仅在跑时**。不在跑就交给
    /// `SessionConversationManager` 原有的时间闸 / 容量闸，与本进程认不认识它无关 ——
    /// 认不认识是「能不能丢」的问题，跑没在跑才是「现在能不能丢」的问题。
    ///
    /// ⚠️ 安全性前提（本轮核实，不是推测）：`AgentLoop.cs:96` 注释写明 `__goal__`
    /// 会话**不落库**、`ResumeFromDb` 从 `GoalRow` 重建状态时对话本来就是空的。
    /// 所以淘汰它 == 一次进程重启后点 Resume，**不丢任何持久数据**。
    ///
    /// `sessionKey` 传**完整的会话 key**（`__goal__goal-context:{goalId}`），不是 goalId。
    /// </summary>
    internal static bool IsGoalConversationRunning(string sessionKey)
    {
        if (!sessionKey.StartsWith("__goal__", StringComparison.Ordinal))
        {
            return false;
        }

        var contextId = sessionKey["__goal__".Length..];
        foreach (var pair in ActiveGoals)
        {
            if (!string.Equals(pair.Value.GoalContextId, contextId, StringComparison.Ordinal))
            {
                continue;
            }

            var goal = pair.Value;
            return goal.RunState == GoalRunStateValues.Running
                || goal.RunTask is { IsCompleted: false };
        }

        // ActiveGoals 里没有 ⇒ 没有在跑的编排（终态已移除 / 从未在本进程恢复）。
        return false;
    }

    /// <summary>
    /// T-133：测试钩子 —— 往 `ActiveGoals` 里塞一条最小可用的 Goal，只为了验证
    /// 「正在跑的 Goal 不会被会话淘汰闸碰」这条判据。
    ///
    /// 为什么不走真实启动路径：`StartGoalAsync` 会拉 provider、写 DB、起编排循环，
    /// 单测里跑不起来也不需要 —— 这里要验的是**淘汰闸的过滤条件**，不是 Goal 编排。
    /// 运行态由参数直接指定（`running` / `paused` / `idle`）。
    /// </summary>
    internal static string RegisterGoalForTest(string goalId, string runState)
    {
        var goal = new GoalContext
        {
            GoalId = goalId,
            GoalContextId = $"goal-context:{goalId}",
            SessionId = $"t133-session-{goalId}",
            Status = GoalStatusValues.Active,
            RunState = runState,
        };
        ActiveGoals[goalId] = goal;
        return goal.GoalContextId;
    }

    /// <summary>T-133：测试钩子 —— 清空 `ActiveGoals`，避免污染后续用例。</summary>
    internal static void ClearGoalsForTest()
    {
        ActiveGoals.Clear();
    }

    /// <summary>
    /// In-memory live snapshot for the panel's 1s poll — no DB involved.
    /// Returns null when the goal is not in memory (terminal or never run in
    /// this process); the caller falls back to DB queries for history.
    /// </summary>
    public static GoalAdaptiveLiveSnapshot? GetLiveSnapshot(string goalId)
    {
        return ActiveGoals.TryGetValue(goalId, out var goal)
            ? goal.AdaptiveLive?.Snapshot()
            : null;
    }

    // ── Event emission ──

    public static async Task EmitRunStateChangedAsync(
        string sessionId,
        GoalActionResult action,
        IWorkerRequestContext context)
    {
        if (string.IsNullOrWhiteSpace(action.GoalId) || string.IsNullOrWhiteSpace(sessionId))
            return;

        var goal = GetContext(action.GoalId);
        var startedAt = goal is null
            ? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            : new DateTimeOffset(goal.StartedAt).ToUnixTimeMilliseconds();
        var payload = new GoalRunStateChanged(
            sessionId,
            action.GoalId,
            action.Status,
            action.RunState,
            action.Action,
            startedAt,
            action.Error);
        try
        {
            await context.EmitEventAsync(
                "goal:run-state",
                payload,
                AgentRuntimeJsonContext.Default.GoalRunStateChanged);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"Failed to emit goal run state: {ex.Message}");
        }
    }

    /// <summary>
    /// Emit a goal progress event to the frontend via the agent stream.
    /// </summary>
    private static async Task EmitGoalEventAsync(
        GoalContext goal,
        GoalEventType eventType,
        string message,
        IWorkerRequestContext context)
    {
        try
        {
            var eventPayload = new AgentRuntimeStreamEvent(
                "goal_progress",
                SubAgentName: $"Goal: {goal.GoalText.Substring(0, Math.Min(50, goal.GoalText.Length))}",
                ToolUseId: goal.GoalId,
                Input: WorkerJsonHelper.BuildJsonElement(w =>
                {
                    w.WriteStartObject();
                    w.WriteString("goalId", goal.GoalId);
                    w.WriteString("sessionId", goal.SessionId);
                    w.WriteString("objective", goal.GoalText);
                    w.WriteString("eventType", eventType.ToString());
                    w.WriteString("message", message);
                    w.WriteString("status", goal.Status);
                    w.WriteString("runState", goal.RunState);
                    w.WriteNumber("currentPlanIndex", goal.CurrentPlanIndex);
                    w.WriteNumber("planCount", goal.Plans.Count);
                    w.WriteNumber("completedPlans", goal.Plans.Count(p => p.Status == GoalPlanStatusValues.Complete));
                    w.WriteNumber("timestamp", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                    w.WriteEndObject();
                }));

            await AgentRuntimeTools.EmitAsync(
                goal.GetOrCreateEventRunState(),
                context,
                eventPayload);
        }
        catch (Exception ex)
        {
            // Event emission failures should not crash the orchestration loop,
            // but a persistently broken channel must leave a trace.
            WorkerLog.Warn($"Failed to emit goal_progress (goal={goal.GoalId}, type={eventType}): {ex.Message}");
        }
    }

    // ── Pending goal (user confirmation required before orchestrator starts) ──

    /// <summary>
    /// Create a pending goal without starting the orchestrator.
    /// The goal will be stored in memory until the user confirms via ConfirmGoalAsync.
    /// </summary>
    public static string CreatePendingGoal(
        string goalId,
        string goalText,
        string sessionId,
        string? workingFolder,
        JsonElement parameters)
    {
        PendingGoals[goalId] = new PendingGoal
        {
            GoalId = goalId,
            SessionId = sessionId,
            GoalText = goalText,
            WorkingFolder = workingFolder,
            Parameters = parameters.Clone()
        };
        return goalId;
    }

    /// <summary>
    /// Emit a goal_progress event for a pending goal so the frontend can
    /// display the confirmation card before the orchestrator starts.
    /// </summary>
    public static async Task EmitPendingGoalAsync(
        string goalId,
        string sessionId,
        string goalText,
        IWorkerRequestContext context)
    {
        WorkerLog.Info($"EmitPendingGoalAsync goalId={goalId} sessionId={sessionId} goalText={goalText.Substring(0, Math.Min(50, goalText.Length))}");
        var eventPayload = new AgentRuntimeStreamEvent(
            "goal_progress",
            SubAgentName: $"Goal: {goalText.Substring(0, Math.Min(50, goalText.Length))}",
            ToolUseId: goalId,
            Input: WorkerJsonHelper.BuildJsonElement(w =>
            {
                w.WriteStartObject();
                w.WriteString("goalId", goalId);
                w.WriteString("sessionId", sessionId);
                w.WriteString("objective", goalText);
                w.WriteString("eventType", "GoalPending");
                w.WriteString("message", $"Goal created: {goalText}. Awaiting your confirmation.");
                w.WriteString("status", "pending");
                w.WriteNumber("currentPlanIndex", -1);
                w.WriteNumber("planCount", 0);
                w.WriteNumber("completedPlans", 0);
                w.WriteNumber("timestamp", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                w.WriteEndObject();
            }));

        // Pending goals have no GoalContext yet; the confirmation-card event
        // uses a throwaway run state disposed right after this single emit.
        // goalId already carries the "goal-" prefix — same runId formula as
        // the active phase's EventRunState, so the stream identity matches.
        var runState = new AgentRuntimeRunState(goalId, sessionId);
        try
        {
            await AgentRuntimeTools.EmitAsync(runState, context, eventPayload);
        }
        catch (Exception ex)
        {
            // Event emission failures should not crash goal creation.
            WorkerLog.Warn($"Failed to emit pending goal_progress (goal={goalId}): {ex.Message}");
        }
        finally
        {
            runState.Dispose();
        }
    }

    /// <summary>
    /// Confirm a pending goal and start the orchestration loop.
    /// </summary>
    public static async Task<bool> ConfirmGoalAsync(
        string goalId,
        string sessionId,
        string? workingFolder,
        JsonElement parameters,
        IWorkerRequestContext context,
        string? modelConfigJson = null)
    {
        if (!PendingGoals.TryGetValue(goalId, out var pending))
            return false;

        // Build and validate Goal-owned parameters before consuming the pending
        // confirmation. If the provider was deleted or the snapshot is invalid,
        // the pending request must remain retryable instead of disappearing.
        var actualParameters = !string.IsNullOrWhiteSpace(modelConfigJson)
            ? BuildParametersForConfirmedGoal(
                pending.Parameters,
                modelConfigJson,
                workingFolder ?? pending.WorkingFolder)
            : parameters.ValueKind == JsonValueKind.Object
                ? parameters
                : pending.Parameters;

        if (!PendingGoals.TryRemove(new KeyValuePair<string, PendingGoal>(goalId, pending)))
            return false;

        try
        {
            await StartAsync(
                pending.GoalText,
                sessionId,
                workingFolder ?? pending.WorkingFolder,
                goalId,
                actualParameters,
                context,
                modelConfigJson);
            return true;
        }
        catch
        {
            PendingGoals.TryAdd(goalId, pending);
            throw;
        }
    }

    /// <summary>
    /// Get a pending goal by goalId, or null if not found.
    /// </summary>
    public static PendingGoal? GetPendingGoal(string goalId)
    {
        return PendingGoals.TryGetValue(goalId, out var pending) ? pending : null;
    }

    /// <summary>
    /// Get the pending goal ID for a session, if one exists.
    /// </summary>
    public static string? GetPendingGoalId(string sessionId)
    {
        foreach (var kvp in PendingGoals)
        {
            if (kvp.Value.SessionId == sessionId)
                return kvp.Key;
        }
        return null;
    }

    /// <summary>
    /// Remove a pending goal (e.g. when the user discards it).
    /// </summary>
    public static void RemovePendingGoal(string goalId)
    {
        PendingGoals.TryRemove(goalId, out _);
    }
}

/// <summary>
/// Pending goal awaiting user confirmation before orchestration starts.
/// </summary>
public sealed class PendingGoal
{
    public string GoalId { get; set; } = string.Empty;
    public string SessionId { get; set; } = string.Empty;
    public string GoalText { get; set; } = string.Empty;
    public string? WorkingFolder { get; set; }
    public JsonElement Parameters { get; set; }
}
