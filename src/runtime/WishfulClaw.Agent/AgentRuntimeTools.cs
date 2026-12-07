// 500 行豁免（2026-11-10，行数以实际为准）：AGENTS.md §大文件拆分 第 5 条「拆得动，但代价大于收益」。
//
// 本文件是**运行配额与并发的单一闸门**：`RunSlots`（8 个并发名额）、`ActiveRuns` 与
// `ActiveSessionRuns` 三份状态互相校验（同一会话不允许并发、配额满要拒、取消要从两份表里摘掉）。
// 这三份状态的读写**跨越接受 / 取消 / 停止 / 子代理 / 清会话五条命令**，拆成独立文件后
// 每条命令都要跨文件看这两份字典的当前值才判得对，排查成本明显上升——这正是 AGENTS.md
// 第 5 条说的「拆完要在双方之间新增共享可变状态」。
//
// 已按职责拆出的部分：
//   - 流事件出口 EmitAsync → AgentRuntimeTools.Emit.cs
//   - 日志与异常脱敏助手 → AgentRuntimeTools.Helpers.cs
/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Collections.Concurrent;
using System.Buffers;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// Agent runtime run management: accept/cancel/stop runs, event emission.
/// Simplified from WishfulClaw — no SubAgent/Team/Reverse support.
/// </summary>
public static partial class AgentRuntimeTools
{
    private const int ProtocolVersion = 1;
    private const int MaxConcurrentRuns = 8;
    private static readonly ConcurrentDictionary<string, AgentRuntimeRunState> ActiveRuns = new(StringComparer.Ordinal);
    // AL-1: one active run per session. SessionConversation hands out live
    // List references that the loop mutates in place — two concurrent runs on
    // the same session would corrupt the shared history.
    private static readonly ConcurrentDictionary<string, byte> ActiveSessionRuns = new(StringComparer.Ordinal);
    private static readonly SemaphoreSlim RunSlots = new(MaxConcurrentRuns, MaxConcurrentRuns);
    private static long _generatedRunId;

    /// <summary>
    /// True when the session currently has an active agent run. Manual context
    /// compression uses this to reject requests that would Replace the
    /// conversation while the loop still holds live list references.
    /// </summary>
    public static bool HasActiveSessionRun(string sessionId) =>
        sessionId.Length > 0 && ActiveSessionRuns.ContainsKey(sessionId);

    // ── Run management ──

    public static Task<WorkerResponse> RunAsync(JsonElement parameters, IWorkerRequestContext context)
    {
        if (!RunSlots.Wait(0))
        {
            return Task.FromResult(WorkerResponse.Error(
                $"Agent run quota exceeded ({MaxConcurrentRuns} concurrent runs)."));
        }

        var runId = NormalizeRunId(JsonHelpers.GetString(parameters, "runId"));
        var sessionId = JsonHelpers.GetString(parameters, "sessionId")?.Trim() ?? string.Empty;
        var initialMessageCount = CountArray(parameters, "messages");
        var state = new AgentRuntimeRunState(runId, sessionId);
        try
        {
            state.ReplaceParameters(parameters.Clone());
        }
        catch
        {
            RunSlots.Release();
            state.Dispose();
            throw;
        }

        if (!ActiveRuns.TryAdd(runId, state))
        {
            RunSlots.Release();
            state.Dispose();
            return Task.FromResult(WorkerResponse.Error($"Agent run already exists: {runId}"));
        }

        // AL-1: enforce single active run per session (empty sessionId runs are
        // exempt — they never touch a shared SessionConversation).
        var sessionKey = sessionId.Length > 0 ? sessionId : null;
        if (sessionKey is not null && !ActiveSessionRuns.TryAdd(sessionKey, 0))
        {
            ActiveRuns.TryRemove(runId, out _);
            RunSlots.Release();
            state.Dispose();
            return Task.FromResult(WorkerResponse.Error(
                $"Session already has an active agent run: {sessionId}. Cancel or wait for it to finish before starting a new one."));
        }

        WorkerLog.Debug(
            $"agent run accepted runId={runId} sessionId={FormatLogValue(sessionId)} " +
            $"messages={initialMessageCount} permissionMode={FormatLogValue(JsonHelpers.GetString(parameters, "permissionMode"))}");

        var backgroundContext = context.ForBackgroundOperation();
        _ = Task.Run(
            async () =>
            {
                try
                {
                    await ExecuteRunAsync(state, backgroundContext);
                }
                catch (Exception ex)
                {
                    // ExecuteRunAsync already has internal try-catch,
                    // but if EmitAsync itself fails (e.g. client disconnected),
                    // the exception would escape as an unobserved task exception.
                    // Catch it here to prevent process crash.
                    WorkerLog.Error(
                        $"agent run outer crash runId={state.RunId} error={FormatExceptionSummary(ex)}");
                    try { ActiveRuns.TryRemove(state.RunId, out _); } catch { }
                    try { RunSlots.Release(); } catch { }
                    try { state.Dispose(); } catch { }
                }
            },
            CancellationToken.None);

        return Task.FromResult(WorkerResponse.Json(
            new AgentRuntimeRunResult(true, runId), AgentRuntimeJsonContext.Default.AgentRuntimeRunResult));
    }

    public static WorkerResponse ConfigureRuntime(JsonElement parameters)
    {
        var maxConcurrentSubAgents = Math.Max(
            1,
            JsonHelpers.GetInt(parameters, "maxConcurrentSubAgents", 1));
        SubAgentConcurrencyLimiter.Configure(maxConcurrentSubAgents);
        return WorkerResponse.FromWriter(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("success", true);
            writer.WriteNumber("maxConcurrentSubAgents", maxConcurrentSubAgents);
            writer.WriteEndObject();
        });
    }

    public static WorkerResponse Cancel(JsonElement parameters)
    {
        var runId = JsonHelpers.GetString(parameters, "runId")?.Trim();
        if (string.IsNullOrEmpty(runId))
        {
            return WorkerResponse.Json(new AgentRuntimeCancelResult(false, null), AgentRuntimeJsonContext.Default.AgentRuntimeCancelResult);
        }

        if (!ActiveRuns.TryGetValue(runId, out var state))
        {
            return WorkerResponse.Json(new AgentRuntimeCancelResult(false, runId), AgentRuntimeJsonContext.Default.AgentRuntimeCancelResult);
        }

        state.Cancel("user");
        WorkerLog.Info($"agent run cancel requested runId={runId}");
        return WorkerResponse.Json(new AgentRuntimeCancelResult(true, runId), AgentRuntimeJsonContext.Default.AgentRuntimeCancelResult);
    }

    /// <summary>
    /// S-308：按 toolUseId 真正停掉一个子 agent（前台或后台）。
    ///
    /// 渲染端右侧 SubAgents 面板的停止按钮调的就是本方法 —— 在此之前后端从未实现过它，
    /// 前端点了只会拿到「no handler」；而 <c>BackgroundSubAgentRegistry.Cancel</c> 只改状态、
    /// 不中断执行。两条加起来就是「界面说有停止，实际停不下来」。
    ///
    /// 返回 cancelled=false 必须如实反映「没停到」，不能为了让界面好看而报成功 ——
    /// 状态与实际不符正是 S-308 登记的那类缺陷。
    /// </summary>
    public static WorkerResponse CancelSubAgent(JsonElement parameters)
    {
        var toolUseId = JsonHelpers.GetString(parameters, "toolUseId")?.Trim();
        if (string.IsNullOrEmpty(toolUseId))
        {
            return WorkerResponse.Error("toolUseId is required.");
        }

        // 跨会话误停防护：渲染端手上能拿到别的会话的 toolUseId，但「停」只在自己会话内成立。
        // sessionId 缺省（工具侧 / 老调用）不拦，避免把正常请求挡掉。
        var sessionId = JsonHelpers.GetString(parameters, "sessionId")?.Trim();
        var record = BackgroundSubAgentRegistry.Get(toolUseId);
        if (record is not null &&
            !string.IsNullOrEmpty(sessionId) &&
            !string.IsNullOrEmpty(record.SessionId) &&
            !string.Equals(record.SessionId, sessionId, StringComparison.Ordinal))
        {
            return WorkerResponse.Error("toolUseId does not belong to this session.");
        }

        var stopped = SubAgentRunControl.TryStop(toolUseId, "user");
        var status = record?.Status.ToString().ToLowerInvariant() ?? "unknown";
        WorkerLog.Info(
            $"sub-agent stop requested toolUseId={FormatLogValue(toolUseId)} " +
            $"stopped={stopped} status={status}");

        return WorkerResponse.FromWriter(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("cancelled", stopped);
            writer.WriteNumber("count", stopped ? 1 : 0);
            writer.WriteString("status", status);
            writer.WriteEndObject();
        });
    }

    public static WorkerResponse RequestStop(JsonElement parameters)
    {
        var runId = JsonHelpers.GetString(parameters, "runId")?.Trim();
        if (string.IsNullOrEmpty(runId))
        {
            return WorkerResponse.Json(new AgentRuntimeStopResult(false, null), AgentRuntimeJsonContext.Default.AgentRuntimeStopResult);
        }

        if (!ActiveRuns.TryGetValue(runId, out var state))
        {
            return WorkerResponse.Json(new AgentRuntimeStopResult(false, runId), AgentRuntimeJsonContext.Default.AgentRuntimeStopResult);
        }

        state.RequestStop("user");
        WorkerLog.Info($"agent run stop requested runId={runId}");
        return WorkerResponse.Json(new AgentRuntimeStopResult(true, runId), AgentRuntimeJsonContext.Default.AgentRuntimeStopResult);
    }

    /// <summary>
    /// Drain buffered background sub-agent completion notifications for a
    /// session whose main run already finalized. Called by the renderer right
    /// before waking the main agent so the reports ride along with the wake
    /// message instead of being lost.
    /// </summary>
    public static WorkerResponse DrainSubAgentNotifications(JsonElement parameters)
    {
        var sessionId = JsonHelpers.GetString(parameters, "sessionId")?.Trim();
        if (string.IsNullOrEmpty(sessionId))
        {
            return WorkerResponse.Json(
                new AgentRuntimeDrainResult(false, new List<JsonElement>()),
                AgentRuntimeJsonContext.Default.AgentRuntimeDrainResult);
        }

        var messages = BackgroundSubAgentNotifications.Drain(sessionId);
        WorkerLog.Info(
            $"drained background sub-agent notifications sessionId={sessionId} count={messages.Count}");
        return WorkerResponse.Json(
            new AgentRuntimeDrainResult(true, messages),
            AgentRuntimeJsonContext.Default.AgentRuntimeDrainResult);
    }

    /// <summary>
    /// Find the first active run for a session and return its parameters (including provider config).
    /// Used by GoalOrchestrator.Resume when the goal has no saved OriginalParameters.
    /// </summary>
    public static bool TryGetSessionParameters(string sessionId, out JsonElement parameters)
    {
        foreach (var kvp in ActiveRuns)
        {
            if (string.Equals(kvp.Value.SessionId, sessionId, StringComparison.Ordinal))
            {
                parameters = kvp.Value.Parameters;
                return true;
            }
        }
        parameters = default;
        return false;
    }

    public static WorkerResponse AppendMessages(JsonElement parameters)
    {
        var runId = JsonHelpers.GetString(parameters, "runId")?.Trim();
        if (string.IsNullOrEmpty(runId))
        {
            return WorkerResponse.Json(new AgentRuntimeAppendMessagesResult(false, null, 0), AgentRuntimeJsonContext.Default.AgentRuntimeAppendMessagesResult);
        }

        if (!ActiveRuns.TryGetValue(runId, out var state))
        {
            return WorkerResponse.Json(new AgentRuntimeAppendMessagesResult(false, runId, 0), AgentRuntimeJsonContext.Default.AgentRuntimeAppendMessagesResult);
        }

        var count = state.EnqueueMessages(parameters);
        WorkerLog.Debug($"agent run append messages runId={runId} count={count}");
        return WorkerResponse.Json(new AgentRuntimeAppendMessagesResult(count > 0, runId, count), AgentRuntimeJsonContext.Default.AgentRuntimeAppendMessagesResult);
    }

    /// <summary>
    /// T-595：把权限档推给**正在跑的那一轮**。
    ///
    /// run 的参数是 <c>agent/run</c> 时整份克隆的快照，跑起来之后没人再看库，所以用户在
    /// 输入框切 YOLO 只改了内存和数据库，这一轮完全不知道。这个接口就是那条缺失的通路。
    ///
    /// 生效粒度：<c>ToolCallProcessor</c> 是**每批**工具调用读一次 <c>permissionMode</c>，
    /// 所以准确定义是「下一批工具调用开始前生效」；同一批里已经起跑的多个工具不半路改判。
    /// </summary>
    public static WorkerResponse UpdatePermission(JsonElement parameters)
    {
        var mode = JsonHelpers.GetString(parameters, "permissionMode")?.Trim();
        var normalized = string.Equals(mode, "fullAccess", StringComparison.OrdinalIgnoreCase) ? "fullAccess"
            : string.Equals(mode, "default", StringComparison.OrdinalIgnoreCase) ? "default"
            : null;
        if (normalized is null)
        {
            return WorkerResponse.Error($"Unknown permissionMode: {mode ?? "(null)"}");
        }

        var runId = JsonHelpers.GetString(parameters, "runId")?.Trim();
        var sessionId = JsonHelpers.GetString(parameters, "sessionId")?.Trim();

        var updated = 0;
        if (!string.IsNullOrEmpty(runId))
        {
            if (ActiveRuns.TryGetValue(runId, out var state))
            {
                ApplyPermissionMode(state, normalized);
                updated = 1;
            }
        }
        else if (!string.IsNullOrEmpty(sessionId))
        {
            foreach (var kvp in ActiveRuns)
            {
                if (!string.Equals(kvp.Value.SessionId, sessionId, StringComparison.Ordinal)) continue;
                ApplyPermissionMode(kvp.Value, normalized);
                updated++;
            }
        }
        else
        {
            return WorkerResponse.Error("agent/update-permission requires runId or sessionId");
        }

        WorkerLog.Info($"agent permission mode updated mode={normalized} sessionId={sessionId} runId={runId} updatedRuns={updated}");
        return WorkerResponse.Json(
            new AgentRuntimeUpdatePermissionResult(true, updated, normalized),
            AgentRuntimeJsonContext.Default.AgentRuntimeUpdatePermissionResult);
    }

    private static void ApplyPermissionMode(AgentRuntimeRunState state, string mode)
    {
        state.ReplaceParameters(WithPermissionMode(state.Parameters, mode));
        // 切到 YOLO 时，已经挂在审批上的那一条也要立刻放行（T-595 §六 定案）：
        // 只更新参数的话，用户切完还得眼睁睁看着弹窗等 300 秒超时。
        if (string.Equals(mode, "fullAccess", StringComparison.Ordinal))
        {
            state.GrantApprovalBypass();
        }
    }

    /// <summary>
    /// 复制一份 run 参数，只把 <c>permissionMode</c> 换掉，其余键原样保留 ——
    /// 直接 new 一份精简对象会让 cwd / projectId / 模型配置这些全部丢失。
    /// </summary>
    private static JsonElement WithPermissionMode(JsonElement parameters, string mode)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            var replaced = false;
            if (parameters.ValueKind == JsonValueKind.Object)
            {
                foreach (var property in parameters.EnumerateObject())
                {
                    if (string.Equals(property.Name, "permissionMode", StringComparison.Ordinal))
                    {
                        writer.WriteString("permissionMode", mode);
                        replaced = true;
                        continue;
                    }
                    property.WriteTo(writer);
                }
            }
            if (!replaced)
            {
                writer.WriteString("permissionMode", mode);
            }
            writer.WriteEndObject();
        }

        using var document = JsonDocument.Parse(buffer.WrittenMemory);
        return document.RootElement.Clone();
    }


    // ── Internal execution ──

    private static async Task ExecuteRunAsync(AgentRuntimeRunState state, IWorkerRequestContext context)
    {
        try
        {
            await EmitAsync(state, context, new AgentRuntimeStreamEvent("loop_start"));

            if (state.IsCancellationRequested)
            {
                await AgentLoop.EmitLoopEndAsync(state, context, AgentLoopEndReasons.Aborted);
                return;
            }

            await AgentLoop.ExecuteLoopAsync(state.Parameters, state, context);
        }
        catch (OperationCanceledException) when (state.IsCancellationRequested)
        {
            await AgentLoop.EmitLoopEndAsync(state, context, AgentLoopEndReasons.Aborted);
        }
        catch (Exception ex) when (state.IsCancellationRequested)
        {
            // 用户主动取消（UI 停止按钮 / 全局 PM 的 stop_session_run）时，provider 抛上来的
            // 不一定是 OperationCanceledException —— abort 传到底层 HTTP / SSE 之后可能变成
            // 别的异常类型，于是掉进下面那个「出错」分支：既发了 error 事件，渲染层又写下一张
            // 错误卡片。取消不是出错，这里按 aborted 收尾（S-202）。
            WorkerLog.Info(
                $"agent run aborted runId={state.RunId} error={FormatExceptionSummary(ex)}");
            await AgentLoop.EmitLoopEndAsync(state, context, AgentLoopEndReasons.Aborted);
        }
        catch (Exception ex)
        {
            var errorSummary = FormatExceptionSummary(ex);
            WorkerLog.Warn($"agent run failed runId={state.RunId} error={errorSummary}");
            var statusCode = ex is ProviderHttpException http ? http.StatusCode : (int?)null;
            await EmitAsync(
                state,
                context,
                new AgentRuntimeStreamEvent(
                    "error",
                    Message: errorSummary,
                    ErrorType: ex.GetType().Name,
                    // A ProviderHttpException reaching here means ProviderRetryPolicy gave
                    // up (retries exhausted). Carrying its status code lets the renderer
                    // decide a quota handover from data, instead of matching the message
                    // text — the message is not a dedicated channel and tool output ends
                    // up in it too.
                    StatusCode: statusCode,
                    Details: errorSummary,
                    StackTrace: ex.StackTrace));
            // S-210：loop_end 也带上成因 —— 渲染端要把「网络中断 / 服务商限流 / 超时」
            // 落进消息 meta 并据实显示，光有一条 error 事件（重启后不再重放）做不到。
            await AgentLoop.EmitLoopEndAsync(
                state,
                context,
                AgentLoopEndReasons.Error,
                errorType: ex.GetType().Name,
                statusCode: statusCode);
        }
        finally
        {
            ActiveRuns.TryRemove(state.RunId, out _);
            // AL-1: release the per-session slot on EVERY exit path — the
            // outer Task.Run catch only covers crashes that escape
            // ExecuteRunAsync, not normal completion.
            if (state.SessionId.Length > 0)
            {
                ActiveSessionRuns.TryRemove(state.SessionId, out _);
            }
            RunSlots.Release();
            state.Dispose();
            WorkerLog.Info($"agent run finalized runId={state.RunId}");
        }
    }

    // ── Reverse response (from renderer tool execution) ──

    // ── Session management ──

    /// <summary>
    /// Clears the SessionConversation state for a given sessionId.
    /// Called when the user deletes a session or clears session messages.
    /// </summary>
    public static WorkerResponse ClearSession(JsonElement parameters)
    {
        var sessionId = JsonHelpers.GetString(parameters, "sessionId")?.Trim();
        if (string.IsNullOrEmpty(sessionId))
        {
            return WorkerResponse.Error("sessionId is required.");
        }

        SessionConversationManager.Remove(sessionId);
        WorkerLog.Info($"agent session cleared sessionId={FormatLogValue(sessionId)}");
        return WorkerResponse.Json(new ClearSessionResult(true, sessionId), AgentRuntimeJsonContext.Default.ClearSessionResult);
    }

    /// <summary>
    /// Clears the S-207 temporary sandbox elevation immediately. Called by the renderer's
    /// "restore" button on the sandbox chip (via main → <c>sandbox/clear-elevation</c>).
    /// The elevation also expires on its own after an hour; this is the manual path.
    ///
    /// The result is a plain <c>{"cleared": true}</c> written by hand rather than a
    /// source-generated record: the shape is trivial and has no consumer that reads a
    /// typed contract, so paying for a new JsonContext entry here would be all cost.
    /// </summary>
    public static WorkerResponse ClearSandboxElevation(JsonElement parameters)
    {
        Tools.SandboxElevationStore.Clear();
        WorkerLog.Info("sandbox elevation cleared by user");
        return WorkerResponse.FromWriter(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("cleared", true);
            writer.WriteEndObject();
        });
    }

    // ── Reverse response (from renderer tool execution) ──

    public static WorkerResponse ReverseResponse(JsonElement parameters)
    {
        return AgentRuntimeReverseRequests.Complete(parameters);
    }

}
