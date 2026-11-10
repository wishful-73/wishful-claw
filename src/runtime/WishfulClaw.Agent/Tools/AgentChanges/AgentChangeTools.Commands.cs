// Agent 变更集的四条 IPC 命令处理器。从 AgentChangeTools.cs 拆出来的。
//
// 拆的理由：这四条命令**只做「参数解包 → 调状态 → 写响应」**，与主文件里的状态管理
// （RecordChange / PruneStale / 快照哈希）是两层。改协议字段跟改状态判据是两件不同的事，
// 混在一个文件里 600 行，排查时要在一堆 private helper 中间找那四个 public 入口。
//
// 用 partial 保持零改动：命令要读 `_changeSets`、要调 `FindChange` / `BuildSnapshot` /
// `WriteHydratedChangeSet`，这些全是主文件的私有成员 —— partial 让它们仍是一个类。
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Tools.AgentChanges;

public static partial class AgentChangeTools
{
    // ── IPC Handlers ──

    public static Task<WorkerResponse> ListSessionHydrated(JsonElement parameters)
    {
        try
        {
            var sessionId = JsonHelpers.GetString(parameters, "sessionId")?.Trim();
            if (string.IsNullOrEmpty(sessionId))
            {
                return Task.FromResult(SuccessResult(w =>
                {
                    w.WritePropertyName("changeSets");
                    w.WriteStartArray();
                    w.WriteEndArray();
                }));
            }

            var sets = _changeSets.Values
                .Where(cs => cs.SessionId == sessionId)
                .ToList();

            return Task.FromResult(SuccessResult(w =>
            {
                w.WritePropertyName("changeSets");
                w.WriteStartArray();
                foreach (var cs in sets)
                    WriteHydratedChangeSet(w, cs);
                w.WriteEndArray();
            }));
        }
        catch (Exception ex)
        {
            return Task.FromResult(ErrorResult(ex.Message));
        }
    }

    public static Task<WorkerResponse> GetHydrated(JsonElement parameters)
    {
        try
        {
            var runId = JsonHelpers.GetString(parameters, "runId");
            if (string.IsNullOrEmpty(runId))
            {
                return Task.FromResult(ErrorResult("runId is required"));
            }

            if (!_changeSets.TryGetValue(runId, out var set))
            {
                return Task.FromResult(SuccessResult(w =>
                {
                    w.WriteNull("changeSet");
                }));
            }

            return Task.FromResult(SuccessResult(w =>
            {
                w.WritePropertyName("changeSet");
                WriteHydratedChangeSet(w, set);
            }));
        }
        catch (Exception ex)
        {
            return Task.FromResult(ErrorResult(ex.Message));
        }
    }

    public static Task<WorkerResponse> DiffLocal(JsonElement parameters)
    {
        try
        {
            var runId = JsonHelpers.GetString(parameters, "runId");
            var changeId = JsonHelpers.GetString(parameters, "changeId");
            if (string.IsNullOrEmpty(runId) || string.IsNullOrEmpty(changeId))
            {
                return Task.FromResult(ErrorResult("runId and changeId are required"));
            }

            var found = FindChange(runId, changeId);
            if (found is null)
            {
                return Task.FromResult(WorkerResponse.FromWriter(w =>
                {
                    w.WriteStartObject();
                    w.WriteBoolean("success", true);
                    w.WriteBoolean("handled", true);
                    w.WriteBoolean("notFound", true);
                    w.WriteEndObject();
                }));
            }

            var change = found.Value.Change;
            var beforeText = ResolveSnapshotFullText(change.Before);
            var afterText = ResolveSnapshotFullText(change.After);

            // Try to read current file content if after snapshot is incomplete
            if (afterText is null && change.Status == "open")
            {
                afterText = TryReadLocalText(change.FilePath);
            }

            if (beforeText is null || afterText is null)
            {
                return Task.FromResult(WorkerResponse.FromWriter(w =>
                {
                    w.WriteStartObject();
                    w.WriteBoolean("success", false);
                    w.WriteBoolean("handled", true);
                    w.WriteBoolean("notFound", false);
                    w.WriteString("error", "Full diff is unavailable for this change");
                    w.WriteEndObject();
                }));
            }

            return Task.FromResult(WorkerResponse.FromWriter(w =>
            {
                w.WriteStartObject();
                w.WriteBoolean("success", true);
                w.WriteBoolean("handled", true);
                w.WriteBoolean("notFound", false);
                w.WriteString("beforeText", beforeText);
                w.WriteString("afterText", afterText);
                w.WriteEndObject();
            }));
        }
        catch (Exception ex)
        {
            return Task.FromResult(ErrorResult(ex.Message));
        }
    }

    public static Task<WorkerResponse> RollbackLocalChange(JsonElement parameters)
    {
        try
        {
            if (!parameters.TryGetProperty("change", out var changeElement) ||
                changeElement.ValueKind != JsonValueKind.Object)
            {
                return Task.FromResult(ErrorResult("Missing required agent change object: change"));
            }

            var filePath = JsonHelpers.GetString(changeElement, "filePath");
            var op = JsonHelpers.GetString(changeElement, "op");
            var status = JsonHelpers.GetString(changeElement, "status");
            var beforeExists = JsonHelpers.GetBool(changeElement, "beforeExists", false);

            if (string.IsNullOrEmpty(filePath))
            {
                return Task.FromResult(ErrorResult("change.filePath is required"));
            }

            // Already reverted?
            if (status == "reverted")
            {
                return Task.FromResult(RollbackResult(true, true, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            }

            // Perform rollback
            if (op == "create")
            {
                // File was created by Agent → delete it
                if (File.Exists(filePath))
                {
                    File.Delete(filePath);
                }
            }
            else
            {
                // File was modified → restore original content
                var beforeText = ResolveBeforeText(changeElement);
                if (beforeExists && beforeText is null)
                {
                    return Task.FromResult(RollbackResult(false, true, null,
                        "Original content was not captured in full (file too large at capture time)"));
                }
                File.WriteAllText(filePath, beforeText ?? string.Empty, Utf8NoBom);
            }

            // Update in-memory status
            var runId = JsonHelpers.GetString(changeElement, "runId");
            var changeId = JsonHelpers.GetString(changeElement, "id");
            if (!string.IsNullOrEmpty(runId) && !string.IsNullOrEmpty(changeId) &&
                _changeSets.TryGetValue(runId, out var set))
            {
                var change = set.Changes.FirstOrDefault(c => c.Id == changeId);
                if (change is not null)
                {
                    change.Status = "reverted";
                    change.RevertedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                }
                set.UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            }

            return Task.FromResult(RollbackResult(true, true, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        }
        catch (Exception ex)
        {
            return Task.FromResult(ErrorResult(ex.Message));
        }
    }
}
