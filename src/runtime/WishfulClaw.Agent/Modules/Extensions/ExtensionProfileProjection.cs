/*
 * T-460 / T-462：T-438 投影的两面 —— 撤销与对账（T-460）、补登（T-462）。
 *
 * 背景（见 docs/plans/t3-iter-10/requirements/T-460.md、T-462.md）：
 * `src/host/extensions/install-projection.ts` 装完会往 profile 根写两样门面：
 *   `<root>/package.json` 的 `dependencies[name]`
 *   `<root>/node_modules/<name>` → 插件目录里真实包的 junction
 * 但卸载路径（本文件的 `Remove`）只删 `extensions/<id>`，门面留在原地就成了
 * **悬空 junction + 幽灵依赖**，dsh 市场读门面读到的是一具尸体。
 *
 * T-460 的判据只有一条，宁可少删不可错删：
 * **链接目标是符号链接、且目标路径落在本仓 `extensions/` 下、且目标已不存在** ⇒ 这是我们的投影残留。
 * 市场自己 pnpm 装的、checkout 的，目标都不在 `extensions/` 下，一条都不碰。
 *
 * T-462 是反方向：装在 T-438 之前的插件从来没被登记过，市场的「已安装」页因此是空的
 * （它只读 `<root>/package.json` 的 `dependencies`）。对账时把它们补回去，
 * 但**只补有 `source.spec` 的、且真实包确实在的** —— 宁可市场看不见，也不要在门面里造一个不存在的东西。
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

        // T-462：先补后清。补只看「有 source.spec + 真实包在」，清只看「悬空」——两者不重叠。
        ReconcileProfileRegistration();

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
    /// T-462：把「已经装在盘上、但门面里没登记」的插件补回去 —— 市场只读门面。
    /// 只补有 `source.kind = registry` + `source.spec` 的，且真实包目录必须在。
    ///
    /// 这里只写 `dependencies`；`node_modules` 那条链接交给 TS 侧（`profile-links.ts`）——
    /// Windows 上建 junction 要走 FSCTL，而 `Directory.CreateSymbolicLink` 实测报「无特权」。
    /// </summary>
    private static void ReconcileProfileRegistration()
    {
        try
        {
            var root = ExtensionsDirectory();
            if (!Directory.Exists(root))
            {
                return;
            }

            var added = new List<string>();
            foreach (var dir in Directory.EnumerateDirectories(root))
            {
                var id = Path.GetFileName(dir);
                if (id.StartsWith('.') ||
                    string.Equals(id, ProfileNodeModulesDirName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var manifestPath = Path.Combine(dir, "extension.json");
                if (!File.Exists(manifestPath))
                {
                    continue;
                }

                var registration = ReadRegistryRegistration(manifestPath);
                if (registration is null)
                {
                    continue;
                }

                var (packageName, version) = registration.Value;
                var packageDir = Path.Combine(
                    dir,
                    ProfileNodeModulesDirName,
                    Path.Combine(packageName.Split('/')));
                // 包不真在就不登记：门面里多一个找不到的包，市场会当成 broken 而不是「未安装」。
                if (!File.Exists(Path.Combine(packageDir, "package.json")))
                {
                    continue;
                }

                if (RecordProfileDependency(root, packageName, version))
                {
                    added.Add(packageName);
                }
            }

            if (added.Count > 0)
            {
                WorkerLog.Info(
                    $"extension profile 补登：{added.Count} 条依赖（{string.Join(", ", added)}）");
            }
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"extension profile 补登异常：{ex.Message}");
        }
    }

    /// <summary>
    /// 从 `extension.json` 读出「registry 来源的包名 + 版本」；没有 `source.spec` 的（手拷/本地开发）返回 null。
    /// </summary>
    private static (string Name, string Version)? ReadRegistryRegistration(string manifestPath)
    {
        try
        {
            if (JsonNode.Parse(File.ReadAllText(manifestPath)) is not JsonObject manifest)
            {
                return null;
            }
            if (manifest["source"] is not JsonObject source)
            {
                return null;
            }
            if (!string.Equals(ReadText(source["kind"]), "registry", StringComparison.OrdinalIgnoreCase))
            {
                return null;
            }

            var spec = ReadText(source["spec"])?.Trim();
            if (string.IsNullOrEmpty(spec))
            {
                return null;
            }

            var name = PackageNameOfSpec(spec);
            if (string.IsNullOrEmpty(name))
            {
                return null;
            }

            var version = VersionOfSpec(spec);
            if (string.IsNullOrEmpty(version))
            {
                version = ReadText(manifest["version"]) ?? "0.0.0";
            }
            return (name, version);
        }
        catch
        {
            return null; // 读坏就当没登记过，下次启动再试
        }
    }

    private static string? ReadText(JsonNode? node)
    {
        try
        {
            return node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// `dshmarket@1.73.23` → `dshmarket`；`@scope/pkg@1.2.3` → `@scope/pkg`；`pkg` → `pkg`。
    /// `file:` / `git:` / URL 这类不是 registry 包名的直接放弃。
    /// </summary>
    private static string? PackageNameOfSpec(string spec)
    {
        var text = spec.Trim();
        if (text.Length == 0 || text.Contains(':'))
        {
            return null;
        }
        var at = text.StartsWith('@') ? text.IndexOf('@', 1) : text.IndexOf('@');
        var name = at > 0 ? text[..at] : text;
        return name.Length == 0 ? null : name;
    }

    private static string? VersionOfSpec(string spec)
    {
        var text = spec.Trim();
        var at = text.StartsWith('@') ? text.IndexOf('@', 1) : text.IndexOf('@');
        if (at <= 0 || at >= text.Length - 1)
        {
            return null;
        }
        return text[(at + 1)..].Trim();
    }

    /// <summary>
    /// 往门面的 `dependencies` 里登记一条。已经有这个键就返回 false（不覆盖用户改过的版本号）。
    /// </summary>
    private static bool RecordProfileDependency(string root, string packageName, string version)
    {
        var profilePkg = Path.Combine(root, ProfilePackageFileName);
        try
        {
            JsonObject document;
            if (File.Exists(profilePkg))
            {
                if (JsonNode.Parse(File.ReadAllText(profilePkg)) is not JsonObject parsed)
                {
                    return false;
                }
                document = parsed;
            }
            else
            {
                document = new JsonObject
                {
                    ["name"] = "wishful-work-extensions",
                    ["private"] = true
                };
            }

            if (document["dependencies"] is not JsonObject dependencies)
            {
                dependencies = new JsonObject();
                document["dependencies"] = dependencies;
            }
            if (dependencies.ContainsKey(packageName))
            {
                return false;
            }

            dependencies[packageName] = version;
            WriteJsonNode(profilePkg, document);
            return true;
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"extension profile 补依赖失败 {packageName}: {ex.Message}");
            return false;
        }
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
