using System.Security.Cryptography;
using System.Text;
using WishfulClaw.Infrastructure.Storage;

namespace WishfulClaw.Agent;

/// <summary>
/// 落盘引用。<see cref="Locator"/> 对消费方不透明——渲染给模型的一律是
/// <see cref="RetrievalHint"/>，这样将来换存储后端不必改提示词。
/// </summary>
internal sealed record SpillRef(string Locator, int Bytes, string RetrievalHint);

/// <summary>
/// 一次清理的结果。字段是「尽力而为」的计数：删除失败（文件被占用、权限不足）
/// 只记进 <see cref="Failures"/>，不影响其它文件，也不让调用方以为整轮失败。
/// </summary>
public sealed record SpillPruneResult(int FilesDeleted, long BytesFreed, int DirectoriesRemoved, int Failures)
{
    public bool IsEmpty => FilesDeleted == 0 && DirectoriesRemoved == 0;

    public override string ToString()
        => $"spill prune: {FilesDeleted} files, {BytesFreed / 1024.0 / 1024.0:F1} MB freed, "
            + $"{DirectoriesRemoved} session dirs removed, {Failures} failures";
}

/// <summary>
/// 对外的 spill 维护入口。SQL 层之外只暴露清理，不暴露 <see cref="SpillStore.SaveText"/>——
/// 落盘路径的口径（会话目录、独占创建、权限收紧）不该被外部绕开。
/// </summary>
public static class SpillMaintenance
{
    /// <summary>
    /// 删除超过 <paramref name="retention"/> 未改动的 spill 文件。
    /// 只扫 <c>spill/session-*</c> 目录，spill 根下的其它内容一律不碰。
    /// </summary>
    public static SpillPruneResult Prune(TimeSpan retention) => SpillStore.Prune(retention);
}

/// <summary>
/// 把过大的工具输出写入会话私有的 spill 目录，供模型按需取回，而不是在内联结果里丢掉中间部分。
///
/// 设计对齐 deepseek-harness 的 spill-local：按会话隔离、独占创建、权限只给所有者。
/// 这里是**尽力而为**的一环——任何失败都直接抛出，由调用方退回原有的内联截断，
/// 绝不因为落盘失败而把一次成功的工具调用变成错误。
/// </summary>
internal static class SpillStore
{
    private const string SpillDirName = "spill";

    internal static SpillRef SaveText(string sessionId, string? suggestedName, string content)
    {
        ArgumentException.ThrowIfNullOrEmpty(sessionId);

        var sessionDir = WishfulClawDataDir.Resolve(SpillDirName, "session-" + HashSessionId(sessionId));
        Directory.CreateDirectory(sessionDir);
        RestrictDirectory(sessionDir);

        var fileName = Guid.NewGuid().ToString("N")[..8] + "-" + SanitizeName(suggestedName);
        var path = Path.Combine(sessionDir, fileName);
        var bytes = Encoding.UTF8.GetBytes(content);

        // 独占创建：CreateNew 在目标已存在（含预埋的符号链接）时直接失败，
        // 避免写入被重定向到会话目录之外。
        using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            stream.Write(bytes, 0, bytes.Length);
        }

        RestrictFile(path);
        return new SpillRef(path, bytes.Length, BuildRetrievalHint(path));
    }

    /// <summary>会话目录名用 sessionId 的哈希，避免会话标示本身泄露到磁盘路径上。</summary>
    private static string HashSessionId(string sessionId)
        => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(sessionId)));

    /// <summary>
    /// 按保留期清理落盘文件。
    ///
    /// 为什么需要：<see cref="SaveText"/> 只写不删，一次 32KB 以上的工具输出就留一个文件，
    /// 且没有任何入口回收——实测数据目录 <c>spill/</c> 已积到 213 MB，占整库 1.75 GB 的 12%。
    /// 保守做法是按 mtime 老化，而不是按体积淘汰：体积淘汰会误删活跃会话刚写的取回目标。
    ///
    /// 判据边界：只删 <c>session-*</c> 目录下、最后写入早于 <c>now - retention</c> 的文件；
    /// 任何单个文件失败只计数不中断；删空的会话目录一并删掉。
    /// </summary>
    internal static SpillPruneResult Prune(TimeSpan retention)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(retention, TimeSpan.Zero);

        var empty = new SpillPruneResult(0, 0, 0, 0);
        var root = WishfulClawDataDir.Resolve(SpillDirName);
        if (!Directory.Exists(root))
            return empty;

        var cutoff = DateTime.UtcNow - retention;
        var files = 0;
        var bytes = 0L;
        var dirs = 0;
        var failures = 0;

        string[] sessionDirs;
        try
        {
            sessionDirs = Directory.GetDirectories(root, "session-*");
        }
        catch (Exception)
        {
            // 连枚举都失败（权限/IO），当作没有可清理的内容：清理永远不该让启动失败。
            return empty;
        }

        foreach (var dir in sessionDirs)
        {
            string[] paths;
            try
            {
                paths = Directory.GetFiles(dir);
            }
            catch (Exception)
            {
                failures++;
                continue;
            }

            foreach (var path in paths)
            {
                try
                {
                    var info = new FileInfo(path);
                    if (!info.Exists)
                        continue;
                    if (info.LastWriteTimeUtc >= cutoff)
                        continue;

                    var length = info.Length;
                    info.Delete();
                    files++;
                    bytes += length;
                }
                catch (Exception)
                {
                    failures++;
                }
            }

            try
            {
                if (Directory.GetFileSystemEntries(dir).Length == 0)
                {
                    Directory.Delete(dir, false);
                    dirs++;
                }
            }
            catch (Exception)
            {
                failures++;
            }
        }

        return new SpillPruneResult(files, bytes, dirs, failures);
    }

    /// <summary>
    /// 把建议名压成单个安全路径段：先取 basename 去掉任何目录成分，再逐字符过滤。
    /// 输入来自工具名，但仍按不可信处理——绝不允许它把文件写出会话目录。
    /// </summary>
    private static string SanitizeName(string? suggestedName)
    {
        if (string.IsNullOrWhiteSpace(suggestedName))
            return "output.txt";

        var name = Path.GetFileName(suggestedName.Trim());
        var sb = new StringBuilder(name.Length);
        foreach (var ch in name)
            sb.Append(char.IsLetterOrDigit(ch) || ch is '.' or '-' or '_' ? ch : '_');

        var safe = sb.ToString().Trim('.', '_');
        if (safe.Length == 0)
            return "output.txt";
        return safe.Length > 64 ? safe[..64] : safe;
    }

    private static string BuildRetrievalHint(string path)
        => "read it back with Read(file_path: \"" + path + "\", offset: 1, limit: 200), "
            + "or Grep(file_path: \"" + path + "\", pattern: \"...\") to search inside it";

    // 下面两个只做「尽力而为」的权限收紧：Windows 上用户目录本身已按用户隔离，
    // 且 ACL 语义与 Unix 不同，这里不强行改写；非 Windows 设成仅所有者可访问，
    // 失败也只是权限没收到最紧，不构成让调用失败的理由。
    private static void RestrictDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
            return;

        try
        {
            File.SetUnixFileMode(
                path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        catch (Exception) { }
    }

    private static void RestrictFile(string path)
    {
        if (OperatingSystem.IsWindows())
            return;

        try
        {
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
        catch (Exception) { }
    }
}
