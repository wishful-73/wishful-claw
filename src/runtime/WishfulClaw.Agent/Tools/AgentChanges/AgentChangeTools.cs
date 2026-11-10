// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。三条独立命令加一份快照模型：`RecordChange`（记录）、`DiffLocal`（比对）、`RollbackLocalChange`（回滚），外加 `BuildSnapshot` / `RollbackResult` / `WriteHydratedChangeSet`。
// 拆分方向：`AgentChangeTools.Record.cs`、`AgentChangeTools.Diff.cs`、`AgentChangeTools.Rollback.cs`，快照模型单独放 `AgentChangeSnapshot.cs`。
// 未拆原因：三条命令共用同一份会话级变更集与 `FileSnapshot`，先抽类型。
using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Tools.AgentChanges;

/// <summary>
/// In-memory file change tracking for Agent operations.
/// Records file snapshots before/after Agent edits and supports rollback.
/// </summary>
public static class AgentChangeTools
{
    private const int InlineTextSnapshotLimitBytes = 64 * 1024;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    /// <summary>
    /// T-134：变更记录的保留期。2 小时，与 <c>SessionConversationManager</c> 的闲置淘汰同口径
    /// （T-040）—— 一个用户不太可能隔 2 小时还回去撤销某个 run 的文件改动。
    ///
    /// 为什么要老化：`_changeSets` 是纯内存表，**原先零清理路径**。而它每条存的是
    /// `Before` + `After` 两份文件全文（单份上限 64 KB，UTF-16 再翻倍）。agent 改文件
    /// 是高频操作，一次重构几十上百条，进程活多久涨多久 —— 这是 worker 内存只涨不降的
    /// 又一条结构性来源。
    ///
    /// 但不能一刀切删：`RollbackLocalChange` 依赖这些快照把文件写回去，删早了用户点
    /// 「撤销」就没数据了。所以判据是**多久没被动过**（`ChangeSet.UpdatedAt` 每次写入
    /// 与撤销都会刷新），而不是创建时间 —— 还在改的 run 会一直续期。
    /// </summary>
    private const long ChangeSetRetentionMs = 2 * 60 * 60 * 1000;

    /// <summary>
    /// T-134：单个 run 的变更条数上限。时间闸压不住「一个超长 run 里改了一万次文件」，
    /// 再加一条容量兜底。
    ///
    /// ⚠️ 口径：**超限砍掉最旧的，意味着那些改动不能再被撤销**。500 条对正常使用足够。
    /// id 是 `{runId}:{序号}`，砍旧的不影响新条目编号，不会出现「撤销 A 回滚到 B」。
    /// </summary>
    private const int MaxChangesPerRun = 500;

    // In-memory storage: runId → change set
    private static readonly ConcurrentDictionary<string, ChangeSet> _changeSets = new();

    // ── Public API (called by FileWriteTool/FileEditTool to record changes) ──

    public static void RecordChange(
        string runId,
        string? sessionId,
        string filePath,
        bool beforeExists,
        string? beforeText,
        string afterText)
    {
        if (string.IsNullOrEmpty(runId)) return;

        var before = BuildSnapshot(beforeExists, beforeText);
        var after = BuildSnapshot(true, afterText);

        // Skip if nothing changed
        if (before.Hash == after.Hash && before.Exists == after.Exists) return;

        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var set = _changeSets.GetOrAdd(runId, _ => new ChangeSet
        {
            RunId = runId,
            SessionId = sessionId,
            Status = "open",
            CreatedAt = now,
            UpdatedAt = now
        });

        var change = new FileChange
        {
            // T-134：用**单调递增**的序号，不用 `Changes.Count + 1`。
            // 容量闸会从头部砍最旧的，`Count` 随之回退 —— 若仍按 Count 生成，
            // 「砍掉 id=1 后 Count=499 ⇒ 下条生成 id=500」，而 id=500 已经存在，
            // 撤销时会命中错误的变更。序号只增不减，id 永不复用。
            Id = $"{runId}:{Interlocked.Increment(ref set.NextChangeSeq)}",
            RunId = runId,
            SessionId = sessionId,
            FilePath = filePath,
            Transport = "local",
            Op = beforeExists ? "modify" : "create",
            Status = "open",
            Before = before,
            After = after,
            CreatedAt = now
        };

        set.Changes.Add(change);
        set.UpdatedAt = now;

        // T-134：容量兜底 —— 单个 run 攒太多就砍最旧的。
        if (set.Changes.Count > MaxChangesPerRun)
        {
            set.Changes.RemoveRange(0, set.Changes.Count - MaxChangesPerRun);
        }

        PruneStale();
    }

    /// <summary>
    /// T-134：回收「早就没人动过」的变更集。
    ///
    /// 挂在 <see cref="RecordChange"/> 尾部而不是新起定时器：写文件本来就是唯一写入点，
    /// 顺手扫一遍没有额外空转成本（不写文件时压根不扫）。表通常个位数到几十条，
    /// 一次全遍历可忽略。
    /// </summary>
    private static void PruneStale()
    {
        if (_changeSets.IsEmpty) return;

        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var live = new List<(string RunId, long UpdatedAt)>(_changeSets.Count);
        foreach (var pair in _changeSets)
        {
            live.Add((pair.Key, pair.Value.UpdatedAt));
        }

        foreach (var stale in SelectStaleRunIds(live, now, ChangeSetRetentionMs))
        {
            _changeSets.TryRemove(stale, out _);
        }
    }

    /// <summary>
    /// T-134：把某个 run 的 `UpdatedAt` 往前拨，模拟「这条早就没人动过」。
    ///
    /// **仅供回归测试**：老化判据是「多久没被动过」，而真实场景要等 2 小时。
    /// 没有这个钩子，TTL 就只能靠推理断言 —— 而「推理正确、代码漏调用」是这类
    /// 缺陷的典型形态（`PruneStale` 写了但没在 `RecordChange` 里调，测试照样全绿）。
    ///
    /// 返回是否命中该 run。
    /// </summary>
    internal static bool BackdateForTest(string runId, long updatedAtMs)
    {
        if (!_changeSets.TryGetValue(runId, out var set)) return false;
        set.UpdatedAt = updatedAtMs;
        return true;
    }

    /// <summary>
    /// T-134：当前驻留的变更集条目数与总变更条数。给探针/诊断一个能直接读的数，
    /// 避免继续靠 managed 猜是哪一块（与 `SessionConversationManager.SnapshotSizes` 同思路）。
    /// </summary>
    internal static (int ChangeSets, int Changes) SnapshotCounts()
    {
        var changes = 0;
        foreach (var pair in _changeSets) changes += pair.Value.Changes.Count;
        return (_changeSets.Count, changes);
    }

    /// <summary>
    /// T-134：老化判定的纯函数内核。抽出来是为了能单测 —— 塞进 static 字典里
    /// 就只能靠等 2 小时去验。
    ///
    /// 参数用 `(runId, updatedAt)` 元组而不是 `ChangeSet`：`ChangeSet` 是 private 嵌套类，
    /// 让它出现在 internal 签名里会把可见性也一起放开，不值当。
    ///
    /// 语义：`updatedAt` 不晚于 `now - retentionMs` 的回收（`<=`，达到保留期即回收），
    /// 与 T-080 时间闸口径一致（`>=`，见 `SessionConversationManager.SelectEvictions`）。
    /// </summary>
    internal static List<string> SelectStaleRunIds(
        IReadOnlyList<(string RunId, long UpdatedAt)> sets,
        long nowMs,
        long retentionMs)
    {
        var stale = new List<string>();
        var cutoff = nowMs - retentionMs;
        foreach (var entry in sets)
        {
            // updatedAt 缺失（<= 0）的条目一律不动：宁可多留，也不要在时钟异常时
            // 把所有还能撤销的记录一次性清掉。
            if (entry.UpdatedAt <= 0) continue;
            if (entry.UpdatedAt <= cutoff) stale.Add(entry.RunId);
        }
        return stale;
    }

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

    // ── Helpers ──

    private static FileSnapshot BuildSnapshot(bool exists, string? text)
    {
        if (!exists || text is null)
        {
            return new FileSnapshot { Exists = exists, Hash = null, Size = 0 };
        }

        var size = Encoding.UTF8.GetByteCount(text);
        var hash = HashText(text);
        var lineCount = text.Length == 0 ? 0 : text.Replace("\r\n", "\n").Split('\n').Length;

        if (size <= InlineTextSnapshotLimitBytes)
        {
            return new FileSnapshot
            {
                Exists = true,
                Text = text,
                FullText = text,
                Hash = hash,
                Size = size,
                LineCount = lineCount
            };
        }

        return new FileSnapshot
        {
            Exists = true,
            PreviewText = text[..Math.Min(1200, text.Length)],
            TextOmitted = true,
            Hash = hash,
            Size = size,
            LineCount = lineCount
        };
    }

    private static string HashText(string text)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(text));
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static string? ResolveSnapshotFullText(FileSnapshot snapshot)
    {
        if (!snapshot.Exists) return string.Empty;
        return snapshot.FullText ?? snapshot.Text;
    }

    private static string? TryReadLocalText(string filePath)
    {
        try
        {
            return File.Exists(filePath) ? File.ReadAllText(filePath, Utf8NoBom) : null;
        }
        catch
        {
            return null;
        }
    }

    private static string? ResolveBeforeText(JsonElement changeElement)
    {
        if (changeElement.TryGetProperty("before", out var before) &&
            before.ValueKind == JsonValueKind.Object)
        {
            if (before.TryGetProperty("fullText", out var fullText) && fullText.ValueKind == JsonValueKind.String)
            {
                return fullText.GetString();
            }
            if (before.TryGetProperty("text", out var text) && text.ValueKind == JsonValueKind.String)
            {
                return text.GetString();
            }
        }
        return null;
    }

    private static (ChangeSet ChangeSet, FileChange Change)? FindChange(string runId, string changeId)
    {
        if (!_changeSets.TryGetValue(runId, out var set)) return null;
        var change = set.Changes.FirstOrDefault(c => c.Id == changeId);
        return change is null ? null : (set, change);
    }

    private static void WriteHydratedChangeSet(Utf8JsonWriter w, ChangeSet set)
    {
        w.WriteStartObject();
        w.WriteString("runId", set.RunId);
        w.WriteString("sessionId", set.SessionId);
        w.WriteString("status", set.Status);
        w.WritePropertyName("changes");
        w.WriteStartArray();
        foreach (var c in set.Changes)
        {
            w.WriteStartObject();
            w.WriteString("id", c.Id);
            w.WriteString("runId", c.RunId);
            w.WriteString("sessionId", c.SessionId);
            w.WriteString("filePath", c.FilePath);
            w.WriteString("transport", c.Transport);
            w.WriteString("op", c.Op);
            w.WriteString("status", c.Status);
            w.WritePropertyName("before");
            WriteSnapshot(w, c.Before);
            w.WritePropertyName("after");
            WriteSnapshot(w, c.After);
            w.WriteNumber("createdAt", c.CreatedAt);
            if (c.RevertedAt.HasValue)
                w.WriteNumber("revertedAt", c.RevertedAt.Value);
            else
                w.WriteNull("revertedAt");
            w.WriteEndObject();
        }
        w.WriteEndArray();
        w.WriteNumber("createdAt", set.CreatedAt);
        w.WriteNumber("updatedAt", set.UpdatedAt);
        w.WriteEndObject();
    }

    private static void WriteSnapshot(Utf8JsonWriter w, FileSnapshot snap)
    {
        w.WriteStartObject();
        w.WriteBoolean("exists", snap.Exists);
        w.WriteString("text", snap.Text);
        w.WriteString("fullText", snap.FullText);
        w.WriteString("previewText", snap.PreviewText);
        if (snap.TextOmitted.HasValue)
            w.WriteBoolean("textOmitted", snap.TextOmitted.Value);
        else
            w.WriteNull("textOmitted");
        w.WriteString("hash", snap.Hash);
        w.WriteNumber("size", snap.Size);
        if (snap.LineCount.HasValue)
            w.WriteNumber("lineCount", snap.LineCount.Value);
        else
            w.WriteNull("lineCount");
        w.WriteEndObject();
    }

    private static WorkerResponse SuccessResult(Action<Utf8JsonWriter> writeProperties) =>
        WorkerResponse.FromWriter(w =>
        {
            w.WriteStartObject();
            w.WriteBoolean("success", true);
            writeProperties(w);
            w.WriteEndObject();
        });

    private static WorkerResponse ErrorResult(string error) =>
        WorkerResponse.FromWriter(w =>
        {
            w.WriteStartObject();
            w.WriteBoolean("success", false);
            w.WriteString("error", error);
            w.WriteEndObject();
        });

    private static WorkerResponse RollbackResult(bool success, bool handled, long? revertedAt, string? reason = null) =>
        WorkerResponse.FromWriter(w =>
        {
            w.WriteStartObject();
            w.WriteBoolean("success", success);
            w.WriteBoolean("handled", handled);
            w.WriteBoolean("reverted", success);
            if (revertedAt.HasValue) w.WriteNumber("revertedAt", revertedAt.Value);
            if (reason is not null) w.WriteString("reason", reason);
            w.WriteEndObject();
        });

    // ── Internal models ──

    private sealed class ChangeSet
    {
        public string RunId { get; set; } = string.Empty;
        public string? SessionId { get; set; }
        public string Status { get; set; } = "open";
        public List<FileChange> Changes { get; } = new();
        public long CreatedAt { get; set; }
        public long UpdatedAt { get; set; }

        /// <summary>
        /// T-134：变更序号的单调计数器。**不能**用 `Changes.Count` —— 容量闸会从
        /// 头部砍最旧的，`Count` 回退会让下一条 id 撞上已存在的编号。
        /// </summary>
        public int NextChangeSeq;
    }

    private sealed class FileChange
    {
        public string Id { get; set; } = string.Empty;
        public string RunId { get; set; } = string.Empty;
        public string? SessionId { get; set; }
        public string FilePath { get; set; } = string.Empty;
        public string Transport { get; set; } = "local";
        public string Op { get; set; } = "modify";
        public string Status { get; set; } = "open";
        public FileSnapshot Before { get; set; } = new();
        public FileSnapshot After { get; set; } = new();
        public long CreatedAt { get; set; }
        public long? RevertedAt { get; set; }
    }

    private sealed class FileSnapshot
    {
        public bool Exists { get; set; }
        public string? Text { get; set; }
        public string? FullText { get; set; }
        public string? PreviewText { get; set; }
        public string? TailPreviewText { get; set; }
        public bool? TextOmitted { get; set; }
        public string? Hash { get; set; }
        public long Size { get; set; }
        public int? LineCount { get; set; }
    }
}
