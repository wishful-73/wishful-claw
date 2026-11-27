using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.Agent;

/// <summary>
/// T-454 刀 4：压缩前把项目进度落到项目里的一个固定文件。
///
/// 要解决的问题很具体：压缩会把「这轮到底干到哪一步」从上下文里抹掉，而压缩摘要只带
/// 「用户最后一句话 + 执行进度」这种极短的快照。真到需要细节时（哪一单在跑、上一笔 commit 是什么），
/// 模型只能靠印象拼 —— 2026-11-01 就是这么把 10-18 的旧口径当成当日现状汇报出去的。
///
/// 所以压缩前写一次盘、摘要里留一行锚点：**压缩后不靠记忆，靠文件**。
///
/// 三条硬约束：
/// 1. **绝不抛**。压缩本身不能被「快照没写成」弄挂 —— 写盘失败只记 warn，返回 null，摘要少一行而已。
/// 2. **不在没有项目的地方写**。非项目会话（无 project_id）与远端（SSH）项目直接跳过：
///    前者没有「项目进度」可言，后者写本地盘等于写进一个没人会去读的地方。
/// 3. **不自动建库**。用 no-arg `EnsureInitialized()` —— 库没初始化就跳过，
///    免得纯逻辑测试里凭空冒出一个用户数据目录。
/// </summary>
public static class ProjectProgressSnapshot
{
    /// <summary>固定路径（相对项目工作目录）。固定是判据的一部分：压缩后要能不看摘要也找得到。</summary>
    public const string RelativePath = ".wishful-claw/notes/progress-snapshot.md";

    /// <summary>
    /// 写快照并返回给压缩摘要用的锚点段落；任何一步不成立都返回 null。
    /// </summary>
    public static string? TryWriteAndAnchor(string? sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
            return null;

        try
        {
            DbClient.EnsureInitialized();
            var db = DbClient.GetClient();

            var location = db.QueryFirstOrDefault(
                "SELECT s.project_id AS project_id, s.working_folder AS session_folder, " +
                "p.working_folder AS project_folder, p.ssh_connection_id AS ssh " +
                "FROM sessions s LEFT JOIN projects p ON p.id = s.project_id WHERE s.id = @sid",
                r => new SnapshotLocation(
                    r.GetNullableString("project_id"),
                    r.GetNullableString("project_folder") ?? r.GetNullableString("session_folder"),
                    r.GetNullableString("ssh")),
                new SqliteParameter("@sid", sessionId));

            if (location is null)
                return null;
            if (!string.IsNullOrEmpty(location.SshConnectionId))
                return null;
            if (string.IsNullOrWhiteSpace(location.ProjectId) || string.IsNullOrWhiteSpace(location.Folder))
                return null;

            var status = ReadStatus(location.ProjectId);
            if (status is null)
                return null;

            var generatedAt = DateTimeOffset.Now;
            var filePath = Path.Combine(
                location.Folder,
                RelativePath.Replace('/', Path.DirectorySeparatorChar));
            var directory = Path.GetDirectoryName(filePath);
            if (!string.IsNullOrEmpty(directory))
                Directory.CreateDirectory(directory);
            File.WriteAllText(filePath, Render(location.ProjectId, status.Value, generatedAt), new UTF8Encoding(false));

            return Anchor(location.ProjectId, status.Value);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"progress snapshot skipped: {ex.GetType().Name}: {ex.Message}");
            return null;
        }
    }

    /// <summary>读刀 3 的聚合视图（口径只有那一份，这里不重新算）。</summary>
    private static JsonElement? ReadStatus(string projectId)
    {
        var response = DbProjectStatusTools.Get(WorkerJsonHelper.BuildJsonElement(w =>
        {
            w.WriteStartObject();
            w.WriteString("projectId", projectId);
            w.WriteEndObject();
        }));

        using var document = JsonDocument.Parse(response.ToJsonBytes(null));
        var root = document.RootElement;
        if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
            return null;
        if (!root.TryGetProperty("result", out var result) || result.ValueKind != JsonValueKind.Object)
            return null;
        if (result.TryGetProperty("success", out var success) && !success.GetBoolean())
            return null;
        if (!result.TryGetProperty("status", out var status) || status.ValueKind != JsonValueKind.Object)
            return null;
        return status.Clone();
    }

    /// <summary>给人读的快照正文：一屏能看完，不追求完整。</summary>
    private static string Render(string projectId, JsonElement status, DateTimeOffset generatedAt)
    {
        var builder = new StringBuilder();
        builder.AppendLine("# 项目进度快照");
        builder.AppendLine();
        builder.AppendLine($"- 生成时刻：{generatedAt:yyyy-MM-dd HH:mm:ss}");
        builder.AppendLine($"- 项目：{projectId}");

        var stage = ReadString(status, "stage");
        builder.AppendLine($"- 当前阶段：{(string.IsNullOrWhiteSpace(stage) ? "（没有在跑或已完成的派单）" : stage)}");

        if (status.TryGetProperty("progress", out var progress) && progress.ValueKind == JsonValueKind.Object)
        {
            var done = ReadInt(progress, "done");
            var total = ReadInt(progress, "total");
            builder.AppendLine($"- 进度：{done} / {total}（只认显式完成与隐式完成，取消/失败不计）");
        }

        if (status.TryGetProperty("last_commit", out var commit) && commit.ValueKind == JsonValueKind.Object)
        {
            builder.AppendLine(
                $"- 最后一笔 commit：{ReadString(commit, "value")}（派单 {ReadString(commit, "dispatch_id")}）");
        }

        if (status.TryGetProperty("active_dispatches", out var active)
            && active.ValueKind == JsonValueKind.Array
            && active.GetArrayLength() > 0)
        {
            builder.AppendLine("- 在跑的派单：");
            foreach (var item in active.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object)
                    continue;
                builder.AppendLine(
                    $"  - {ReadString(item, "dispatch_id")} · {ReadString(item, "session_id")} · " +
                    $"{ReadString(item, "status")} · {ReadString(item, "instruction")}");
            }
        }
        else
        {
            builder.AppendLine("- 在跑的派单：（无）");
        }

        builder.AppendLine();
        builder.AppendLine("> 本文件由压缩前的自动快照写入，覆盖上一版。它是「那一刻的事实」，不是实时状态。");
        return builder.ToString();
    }

    /// <summary>摘要里的锚点段落：只写「到哪一步 + 去哪读」，不把整份快照塞进上下文。</summary>
    private static string Anchor(string projectId, JsonElement status)
    {
        var stage = ReadString(status, "stage");
        var done = 0;
        var total = 0;
        if (status.TryGetProperty("progress", out var progress) && progress.ValueKind == JsonValueKind.Object)
        {
            done = ReadInt(progress, "done");
            total = ReadInt(progress, "total");
        }

        var commit = status.TryGetProperty("last_commit", out var commitRow) && commitRow.ValueKind == JsonValueKind.Object
            ? ReadString(commitRow, "value")
            : null;

        var parts = new List<string>
        {
            $"当前阶段：{(string.IsNullOrWhiteSpace(stage) ? "（无在跑派单）" : stage)}",
            $"进度：{done}/{total}"
        };
        if (!string.IsNullOrWhiteSpace(commit))
            parts.Add($"最后 commit：{commit}");

        return $"【项目进度快照 · {projectId}】\n" +
               $"{string.Join("；", parts)}。\n" +
               $"完整快照已写入 `{RelativePath}`（压缩前落盘）；需要细节时读它，不要凭印象拼。";
    }

    private static string ReadString(JsonElement element, string name)
        => element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() ?? string.Empty
            : string.Empty;

    private static int ReadInt(JsonElement element, string name)
        => element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number
            ? value.GetInt32()
            : 0;

    private sealed record SnapshotLocation(string? ProjectId, string? Folder, string? SshConnectionId);
}
