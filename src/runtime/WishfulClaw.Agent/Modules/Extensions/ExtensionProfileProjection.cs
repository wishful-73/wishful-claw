/*
 * T-460：T-438 投影的**反面** —— 撤销与对账。
 *
 * 背景（见 docs/plans/t3-iter-10/requirements/T-460.md）：
 * `src/host/extensions/install-projection.ts` 装完会往 profile 根写两样门面：
 *   `<root>/package.json` 的 `dependencies[name]`
 *   `<root>/node_modules/<name>` → 插件目录里真实包的 junction
 * 但卸载路径（本文件的 `Remove`）只删 `extensions/<id>`，门面留在原地就成了
 * **悬空 junction + 幽灵依赖**，dsh 市场读门面读到的是一具尸体。
 *
 * 这里的判据只有一条，宁可少删不可错删：
 * **链接目标是符号链接、且目标路径落在本仓 `extensions/` 下、且目标已不存在** ⇒ 这是我们的投影残留。
 * 市场自己 pnpm 装的、checkout 的，目标都不在 `extensions/` 下，一条都不碰。
 */

using System.Text.Json.Nodes;

using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Modules.Extensions;

public static partial class ExtensionManifestStore
{
    private const string ProfilePackageFileName = "package.json";
    private const string ProfileNodeModulesDirName = "node_modules";
    private static bool profileReconciled;

    /// <summary>
    /// 撤掉一个包在 profile 根留下的投影。包名缺失时什么也不做（手拷进来的插件本来就没有投影）。
    /// </summary>
    private static void UnprojectFromProfile(string? packageName)
    {
        var name = packageName?.Trim();
        if (string.IsNullOrEmpty(name))
        {
            return;
        }

        var root = ExtensionsDirectory();
        var linkPath = Path.Combine(root, ProfileNodeModulesDirName, name);

        // 只删「确实是链接」的那一层：真实目录可能是 npm 自己装的，不归我们删。
        var removedLink = false;
        if (Directory.Exists(linkPath) && IsReparsePoint(linkPath))
        {
            try
            {
                Directory.Delete(linkPath, recursive: false);
                removedLink = true;
            }
            catch (Exception ex)
            {
                WorkerLog.Warn($"extension profile unproject 删链接失败 {name}: {ex.Message}");
            }
        }

        // 链接删掉了才摘依赖 —— 没删掉说明门面还在，摘了就前后不一致。
        if (removedLink)
        {
            TryRemoveProfileDependency(root, name);
        }
    }

    /// <summary>
    /// 启动后第一次 `List` 时对账一遍：清掉历史卸载留下的悬空投影。
    /// 每个进程只跑一次；任何异常只记日志，不能影响扩展列表本身。
    /// </summary>
    private static void ReconcileProfileProjection()
    {
        if (profileReconciled)
        {
            return;
        }
        profileReconciled = true;

        try
        {
            var root = ExtensionsDirectory();
            var nodeModules = Path.Combine(root, ProfileNodeModulesDirName);
            if (!Directory.Exists(nodeModules))
            {
                return;
            }

            var stale = new List<string>();
            foreach (var entry in Directory.EnumerateDirectories(nodeModules))
            {
                var info = new DirectoryInfo(entry);
                var target = info.LinkTarget;
                if (string.IsNullOrEmpty(target))
                {
                    continue; // 真实目录，不归我们管
                }

                string resolved;
                try
                {
                    resolved = Path.GetFullPath(Path.IsPathRooted(target) ? target : Path.Combine(entry, target));
                }
                catch
                {
                    continue;
                }

                // 只处理「指向本仓 extensions/ 且已不存在」的链接。
                if (!IsUnderRoot(resolved, root) || Directory.Exists(resolved) || File.Exists(resolved))
                {
                    continue;
                }

                var name = info.Name;
                try
                {
                    Directory.Delete(entry, recursive: false);
                    stale.Add(name);
                }
                catch (Exception ex)
                {
                    WorkerLog.Warn($"extension profile 对账删链接失败 {name}: {ex.Message}");
                }
            }

            foreach (var name in stale)
            {
                TryRemoveProfileDependency(root, name);
            }

            if (stale.Count > 0)
            {
                WorkerLog.Info($"extension profile 对账：清掉 {stale.Count} 条悬空投影（{string.Join(", ", stale)}）");
            }
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"extension profile 对账异常：{ex.Message}");
        }
    }

    private static bool IsReparsePoint(string path)
    {
        try
        {
            return new DirectoryInfo(path).Attributes.HasFlag(FileAttributes.ReparsePoint);
        }
        catch
        {
            return false;
        }
    }

    private static bool IsUnderRoot(string path, string root)
    {
        var normalizedRoot = Path.GetFullPath(root);
        var normalized = Path.GetFullPath(path);
        return normalized.StartsWith(normalizedRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// 从根 `package.json` 的 `dependencies` 里摘掉一个键。
    /// 文件读坏或写失败都只记日志 —— 门面不是真源（真源是 `extensions/<id>/extension.json`）。
    /// </summary>
    private static void TryRemoveProfileDependency(string root, string packageName)
    {
        var profilePkg = Path.Combine(root, ProfilePackageFileName);
        if (!File.Exists(profilePkg))
        {
            return;
        }

        try
        {
            if (JsonNode.Parse(File.ReadAllText(profilePkg)) is not JsonObject document)
            {
                return;
            }
            if (document["dependencies"] is not JsonObject dependencies || !dependencies.ContainsKey(packageName))
            {
                return;
            }

            dependencies.Remove(packageName);
            WriteJsonNode(profilePkg, document);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"extension profile 摘依赖失败 {packageName}: {ex.Message}");
        }
    }
}
