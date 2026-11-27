using System.Collections.Concurrent;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Infrastructure.Storage;
using WishfulClaw.Workspace.Memory;

namespace WishfulClaw.Agent;

/// <summary>
/// Caches built system prompts by input parameters.
/// Design inspired by Reasonix: system prompt is built once (boot equivalent)
/// and stays byte-stable across turns to maximize provider prefix cache hits.
/// Memory content (MEMORY.md) is read once and cached — mid-session changes
/// don't touch the prefix, they ride transient user-message injection.
/// </summary>
public static class SystemPromptCache
{
    private static readonly ConcurrentDictionary<string, string> _cache = new();

    /// <summary>
    /// Returns cached prompt if key matches, otherwise builds and caches.
    /// </summary>
    public static string GetOrBuild(string cacheKey, Func<string> builder)
    {
        return _cache.GetOrAdd(cacheKey, _ => builder());
    }

    /// <summary>
    /// Invalidate a specific cache entry (e.g., persona edited).
    /// </summary>
    public static void Invalidate(string cacheKey)
    {
        _cache.TryRemove(cacheKey, out _);
    }

    /// <summary>
    /// Clear all cached prompts.
    /// </summary>
    public static void Clear() => _cache.Clear();

    /// <summary>
    /// Compute a cache key from the parameters that affect system prompt content.
    /// Changes to any of these will miss the cache and rebuild.
    /// AL-2: the key also carries a content fingerprint of the persona's
    /// markdown files (identity/soul/ontology/agents) so editing a persona in
    /// place — same personaId, changed files — naturally misses instead of
    /// serving a stale prompt until worker restart. MEMORY.md mtime rides along
    /// so memory hot-writes rebuild on the next session too.
    /// iter-32 S-79: the sandbox flag rides along because the prompt carries a
    /// sandbox section — toggling the setting must rebuild, not serve a prompt
    /// that disagrees with what the tool layer actually enforces.
    /// </summary>
    public static string ComputeKey(
        string? personaId,
        string? workingFolder,
        string? language,
        string? userRules,
        string? sshConnectionId,
        string? projectId,
        string? sessionMode = null,
        string? pluginId = null,
        string? externalChatId = null,
        bool sandboxEnabled = true,
        bool memoryFullInjection = false,
        string? extensionPromptSections = null)
    {
        return string.Join('|',
            personaId ?? string.Empty,
            workingFolder ?? string.Empty,
            language ?? string.Empty,
            userRules ?? string.Empty,
            sshConnectionId ?? string.Empty,
            projectId ?? string.Empty,
            sessionMode ?? string.Empty,
            pluginId ?? string.Empty,
            externalChatId ?? string.Empty,
            sandboxEnabled ? "sandbox" : "nosandbox",
            // T-142 补完（旧实现 S-313 §6.6）：两种模式产出的提示内容不同，必须分开成键，
            // 否则切换开关后拿到的是另一种模式的旧缓存。
            memoryFullInjection ? "memfull" : "memptr",
            // T-367：扩展片段进了提示词，就必须进 key —— 否则装/卸/改插件后仍命中旧提示词，
            // 症状是「装了要重启才生效」，正是这单要消灭的事。
            // 用长度 + 哈希而不是全文：key 只进内存字典，没必要背一份副本；
            // 而长度配哈希足够区分「同一段」与「换了内容」，不必自己做全等于比较。
            ExtensionPromptFingerprint(extensionPromptSections),
            GetPersonaFingerprint(personaId, workingFolder),
            // T-142（旧实现 S-314）：上面那段注释早就写着「MEMORY.md mtime rides along
            // so memory hot-writes rebuild on the next session too」，但 key 里从来没有它 ——
            // 这句话从来没成立过，跨会话一直读到的是旧快照。
            // 只在全文注入模式下进 key：指针模式提示里只有一行恒定路径，
            // 内容变了前缀也不用重建，带上 mtime 等于拿命中率换一个不存在的收益。
            memoryFullInjection
                ? GetMemoryFingerprint(sshConnectionId, projectId, workingFolder)
                : string.Empty);
    }

    /// <summary>
    /// T-367：扩展片段的指纹。空 / null 一律归为空串，让「没装插件」与「装了但无片段」同键 ——
    /// 两者产出的提示词本来就一样，分键只会白白多存一份。
    /// </summary>
    private static string ExtensionPromptFingerprint(string? sections)
    {
        if (string.IsNullOrWhiteSpace(sections)) return string.Empty;
        var bytes = System.Text.Encoding.UTF8.GetBytes(sections);
        var hash = System.Security.Cryptography.SHA256.HashData(bytes);
        return $"ext{bytes.Length}:{Convert.ToHexString(hash, 0, 8)}";
    }

    /// <summary>
    /// T-142（旧实现 S-314）：热记忆文件的 mtime，进 cacheKey 用。
    ///
    /// 只在「提示里带记忆正文」时才有意义 —— 一旦切到指针模式（提示只放一行路径），
    /// 这里应该返回空串，否则内容没变时前缀也会白白重建，拿命中率换一个不存在的收益。
    /// 判据放在调用方（<see cref="ComputeKey"/> 的 memoryFullInjection 分支），
    /// 这个方法只负责「给定 scope 算出 mtime」。
    /// </summary>
    private static string GetMemoryFingerprint(
        string? sshConnectionId,
        string? projectId,
        string? workingFolder)
    {
        try
        {
            var scope = MemoryPathResolver.ResolveScope(sshConnectionId, projectId, workingFolder);
            var path = MemoryPathResolver.GetMemoryFilePath(scope);
            return File.Exists(path)
                ? File.GetLastWriteTimeUtc(path).Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture)
                : string.Empty;
        }
        catch (Exception ex)
        {
            // 指纹失败不能拖垮建提示，退化成「这份 key 对记忆不敏感」。
            WorkerLog.Debug($"SystemPromptCache: memory fingerprint failed: {ex.Message}");
            return string.Empty;
        }
    }

    /// <summary>
    /// Cheap fingerprint: max LastWriteTimeUtc ticks across the persona's four
    /// markdown files (or empty when the persona has no directory). Ticks are
    /// stable while files are untouched, change on any edit.
    /// </summary>
    private static string GetPersonaFingerprint(string? personaId, string? workingFolder)
    {
        if (string.IsNullOrWhiteSpace(personaId))
        {
            return string.Empty;
        }

        try
        {
            var globalDir = WishfulClawDataDir.Resolve("personas", personaId);
            var dir = !string.IsNullOrWhiteSpace(workingFolder)
                ? Path.Combine(WishfulClawDataDir.ProjectRoot(workingFolder), "personas", personaId)
                : globalDir;

            long latest = 0;
            if (Directory.Exists(dir))
            {
                foreach (var f in Directory.EnumerateFiles(dir, "*.md"))
                {
                    var ticks = File.GetLastWriteTimeUtc(f).Ticks;
                    if (ticks > latest) latest = ticks;
                }
            }
            else if (Directory.Exists(globalDir))
            {
                foreach (var f in Directory.EnumerateFiles(globalDir, "*.md"))
                {
                    var ticks = File.GetLastWriteTimeUtc(f).Ticks;
                    if (ticks > latest) latest = ticks;
                }
            }

            return latest.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        catch (Exception ex)
        {
            // Fingerprinting must never break prompt building; on failure the
            // key just loses its file-sensitivity for this run.
            WorkerLog.Debug($"SystemPromptCache: persona fingerprint failed id={personaId}: {ex.Message}");
            return string.Empty;
        }
    }
}
