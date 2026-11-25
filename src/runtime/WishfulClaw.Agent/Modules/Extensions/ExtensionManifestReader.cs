using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Modules.Extensions;

/// <summary>
/// Partial of ExtensionManifestStore — typed manifest reading
/// </summary>
public static partial class ExtensionManifestStore
{
    // ── Manifest reading (typed) ──

    /// <summary>
    /// 清单里有没有 dsh 形态的内容（T-389）。
    ///
    /// dsh 插件不靠 tools/views 工作：宿主半是 cordis 的 <c>entry</c>，浏览器半是
    /// <c>dshClientEntry</c>，注入补丁在 <c>dshBundle</c>。有这个就不算空壳。
    /// </summary>
    private static bool HasDshPayload(JsonElement root) =>
        ReadString(root, "dshClientEntry").Trim().Length > 0 ||
        (root.TryGetProperty("dshClient", out var client) && client.ValueKind == JsonValueKind.Object) ||
        (root.TryGetProperty("dshBundle", out var bundle) && bundle.ValueKind == JsonValueKind.Object) ||
        // T-482：纯 host 半的 dsh 插件只有 entry + 安装器写的 source，见
        // ExtensionManifestNormalizer.HasKnownInstallSource 的注释。
        HasKnownInstallSource(root);

    /// <summary>
    /// 汇总所有**已装插件**声明的资产（T-186）。资产目录拿它跟内置表合并。
    ///
    /// 不读 `extensions.json` 的启用状态：资产是「主程序共享区的文件」，
    /// 用户可以先把几百 MB 的模型下好、再启用插件；按启用状态过滤会让
    /// 「装了但没开」的插件在界面上凭空多出一个「未知 id」。
    ///
    /// 单个插件读崩不影响其它插件 —— 坏清单记一条 warn 就跳过，
    /// 否则一个手写的坏 extension.json 能让整个资产面板空白。
    /// </summary>
    public static IReadOnlyList<NativeExtensionAssetDefinition> CollectAssetDeclarations()
    {
        var collected = new List<NativeExtensionAssetDefinition>();
        string root;
        try
        {
            root = ExtensionsDirectory();
            if (!Directory.Exists(root)) return collected;
        }
        catch
        {
            return collected;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var directory in Directory.EnumerateDirectories(root))
        {
            var manifestPath = Path.Combine(directory, ExtensionManifestFileName);
            if (!File.Exists(manifestPath)) continue;

            try
            {
                var manifest = ReadManifest(directory);
                var id = Path.GetFileName(directory);
                if (!string.Equals(manifest.Id, id, StringComparison.Ordinal))
                {
                    // 目录名与 id 不一致 ⇒ 这个目录不是本程序装出来的，跳过
                    continue;
                }

                foreach (var asset in manifest.Assets)
                {
                    if (!seen.Add(asset.Id))
                    {
                        WorkerLog.Warn($"asset id duplicated across extensions id={asset.Id} at={id}");
                        continue;
                    }
                    // 归属插件由这里填，不信清单自报（见 NativeExtensionAssetDefinition.OwnerId）
                    collected.Add(asset with { OwnerId = id });
                }
            }
            catch (Exception ex)
            {
                WorkerLog.Warn($"extension assets skipped id={Path.GetFileName(directory)} error={ex.GetType().Name}: {ex.Message}");
            }
        }

        return collected;
    }

    private static NativeExtensionManifest ReadManifest(string extensionPath)
    {
        var manifestPath = Path.Combine(extensionPath, ExtensionManifestFileName);
        using var document = ReadManifestDocument(manifestPath);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException("extension.json must contain an object");
        }

        var schemaVersion = ReadInt(root, "schemaVersion", 0);
        if (schemaVersion != 1)
        {
            throw new InvalidOperationException("extension schemaVersion must be 1");
        }

        var id = NormalizeId(ReadString(root, "id"));
        if (!IsValidExtensionId(id))
        {
            throw new InvalidOperationException("extension id must be 2-64 chars using lowercase letters, numbers, _ or -");
        }

        var name = ReadString(root, "name").Trim();
        var version = ReadString(root, "version").Trim();
        if (name.Length == 0)
        {
            throw new InvalidOperationException("extension name is required");
        }
        if (version.Length == 0)
        {
            throw new InvalidOperationException("extension version is required");
        }

        var configSchema = ReadConfigSchema(root);
        var networkPermissions = ReadNetworkPermissions(root);
        var tools = ReadTools(root);
        var views = ReadViews(root, extensionPath);
        // S-240：插件可以「只声明视图、不声明任何工具」（纯 UI 插件），所以不再要求 tools 非空，
        // 但两者至少要有一项 —— 否则这个插件装进来什么也做不了。
        // T-389：dsh 形态的插件没有 tools/views（宿主半 cordis entry + 浏览器半 dshClientEntry），
        // 不认它就是「装上了但读不出来」。
        if (tools.Count == 0 && views.Count == 0 && !HasDshPayload(root))
        {
            throw new InvalidOperationException("extension must define at least one tool or view");
        }
        var assets = ReadAssets(root);
        if (tools.Any(static tool => tool.Kind == "js") &&
            ReadString(root, "entry").Trim().Length == 0)
        {
            throw new InvalidOperationException("extension entry is required for js tools");
        }

        return new NativeExtensionManifest(
            schemaVersion,
            id,
            name,
            version,
            configSchema,
            networkPermissions,
            tools,
            views,
            assets);
    }

    /// <summary>
    /// 校验插件内的相对路径（视图 / 渲染器 / 组件的 entry）。防「读到自己目录外」。
    /// 这里只做路径合法性，不要求文件存在 —— 声明阶段允许先写清单后放文件。
    /// </summary>
    private static string ValidateManifestEntry(string extensionDir, string entry, string context)
    {
        var normalized = entry.Trim().Replace('\\', '/');
        if (normalized.Length == 0)
        {
            throw new InvalidOperationException($"{context} entry is required");
        }
        if (Path.IsPathRooted(normalized) || normalized.StartsWith('/') || normalized.Contains(':'))
        {
            throw new InvalidOperationException($"{context} entry must be a relative path");
        }

        var rootFull = Path.GetFullPath(extensionDir);
        var rootPrefix = rootFull.EndsWith(Path.DirectorySeparatorChar)
            ? rootFull
            : rootFull + Path.DirectorySeparatorChar;
        var targetFull = Path.GetFullPath(Path.Combine(rootFull, normalized));
        if (!targetFull.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"{context} entry must stay inside the extension directory");
        }

        return normalized;
    }

    /// <summary>解析 `views[]`（S-240）。`id` 在插件内唯一，`navOrder` 缺省 100。</summary>
    private static List<NativeExtensionViewDefinition> ReadViews(JsonElement root, string extensionDir)
    {
        var views = new List<NativeExtensionViewDefinition>();
        if (!root.TryGetProperty("views", out var viewsElement) || viewsElement.ValueKind != JsonValueKind.Array)
        {
            return views;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in viewsElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var id = ReadString(item, "id").Trim();
            if (!ViewIdRegex().IsMatch(id))
            {
                throw new InvalidOperationException("invalid extension view id");
            }
            if (!seen.Add(id))
            {
                throw new InvalidOperationException($"duplicate view id: {id}");
            }

            var title = ReadString(item, "title").Trim();
            if (title.Length == 0)
            {
                title = id;
            }

            var entry = ValidateManifestEntry(extensionDir, ReadString(item, "entry"), $"view \"{id}\"");
            var navOrder = 100;
            if (item.TryGetProperty("nav", out var nav) && nav.ValueKind == JsonValueKind.Object)
            {
                navOrder = ReadInt(nav, "order", 100);
            }

            views.Add(new NativeExtensionViewDefinition(id, title, entry, navOrder));
        }

        return views;
    }

    /// <summary>
    /// 解析 `assets[]`。
    ///
    /// **T-186 起资产自描述**：插件自己声明 name / desc / kind / size / sha256 / urls，
    /// 主程序只当通用下载器。老格式 `{ id, optional }` 仍然接受 —— 那种写法没有 urls，
    /// 目录会回退到内置表按 id 查（迁移期兼容，新插件别这么写）。
    ///
    /// 校验只做「能一次说清、错了立刻能发现」的几项：id 唯一、size 非负、
    /// sha256 是 64 位十六进制、urls 里没有空串。**不联网、不校验文件存在** ——
    /// 那是下载器运行时的事。
    /// </summary>
    private static List<NativeExtensionAssetDefinition> ReadAssets(JsonElement root)
    {
        var assets = new List<NativeExtensionAssetDefinition>();
        if (!root.TryGetProperty("assets", out var assetsElement) || assetsElement.ValueKind != JsonValueKind.Array)
        {
            return assets;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in assetsElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var id = ReadString(item, "id").Trim();
            if (id.Length == 0)
            {
                throw new InvalidOperationException("extension asset id is required");
            }
            if (!seen.Add(id))
            {
                throw new InvalidOperationException($"duplicate asset id: {id}");
            }

            var size = ReadLong(item, "size", 0);
            if (size < 0)
            {
                throw new InvalidOperationException($"asset \"{id}\" size must not be negative");
            }

            var sha256 = ReadString(item, "sha256").Trim().ToLowerInvariant();
            if (sha256.Length > 0 && !Sha256Regex().IsMatch(sha256))
            {
                throw new InvalidOperationException($"asset \"{id}\" sha256 must be 64 hex chars");
            }

            var urls = new List<string>();
            if (item.TryGetProperty("urls", out var urlsElement) && urlsElement.ValueKind == JsonValueKind.Array)
            {
                foreach (var url in urlsElement.EnumerateArray())
                {
                    if (url.ValueKind != JsonValueKind.String)
                    {
                        continue;
                    }
                    var text = (url.GetString() ?? string.Empty).Trim();
                    if (text.Length == 0)
                    {
                        throw new InvalidOperationException($"asset \"{id}\" urls must not contain empty entries");
                    }
                    if (text.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                        text.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                    {
                        urls.Add(text);
                    }
                    else
                    {
                        throw new InvalidOperationException($"asset \"{id}\" url must be http(s): {text}");
                    }
                }
            }

            var name = ReadString(item, "name").Trim();
            var kind = ReadString(item, "kind").Trim().ToLowerInvariant();

            assets.Add(new NativeExtensionAssetDefinition(
                id,
                ReadBool(item, "optional", false),
                name.Length > 0 ? name : id,
                ReadString(item, "desc").Trim(),
                kind.Length > 0 ? kind : "binary",
                size,
                sha256,
                urls));
        }

        return assets;
    }

    private static List<NativeExtensionConfigField> ReadConfigSchema(JsonElement root)
    {
        if (!root.TryGetProperty("configSchema", out var schema) || schema.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var fields = new List<NativeExtensionConfigField>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in schema.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var key = ReadString(item, "key").Trim();
            if (key.Length == 0)
            {
                continue;
            }
            if (!seen.Add(key))
            {
                throw new InvalidOperationException($"duplicate config key: {key}");
            }

            var type = ReadString(item, "type") == "secret" ? "secret" : "text";
            var defaultValue = item.TryGetProperty("defaultValue", out var defaultElement) &&
                defaultElement.ValueKind == JsonValueKind.String
                    ? defaultElement.GetString()
                    : null;
            fields.Add(new NativeExtensionConfigField(key, type, defaultValue));
        }

        return fields;
    }

    private static List<string> ReadNetworkPermissions(JsonElement root)
    {
        if (!root.TryGetProperty("permissions", out var permissions) ||
            permissions.ValueKind != JsonValueKind.Object ||
            !permissions.TryGetProperty("network", out var network) ||
            network.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var values = new List<string>();
        foreach (var item in network.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String &&
                item.GetString() is { } value &&
                value.Trim().Length > 0)
            {
                values.Add(value.Trim());
            }
        }
        return values;
    }

    private static List<NativeExtensionToolDefinition> ReadTools(JsonElement root)
    {
        // S-240：tools 可以整体省略（纯 UI 插件）。「至少一项」的校验上移到 ReadManifest，
        // 那里能同时看到 views，不会把只有视图的插件误杀。
        if (!root.TryGetProperty("tools", out var toolsElement) || toolsElement.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var tools = new List<NativeExtensionToolDefinition>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in toolsElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var name = ReadString(item, "name").Trim();
            if (!ToolNameRegex().IsMatch(name))
            {
                throw new InvalidOperationException("invalid extension tool name");
            }
            if (!seen.Add(name))
            {
                throw new InvalidOperationException($"duplicate tool name: {name}");
            }

            var kind = ReadString(item, "kind").Trim();
            if (kind == "js")
            {
                var handler = ReadString(item, "handler").Trim();
                if (handler.Length == 0)
                {
                    throw new InvalidOperationException($"js tool \"{name}\" requires handler");
                }
                tools.Add(new NativeExtensionToolDefinition(name, kind, null, handler));
                continue;
            }
            if (kind != "http")
            {
                throw new InvalidOperationException($"tool \"{name}\" kind must be \"http\" or \"js\"");
            }

            var http = ReadHttpDefinition(name, item);
            tools.Add(new NativeExtensionToolDefinition(name, kind, http, null));
        }

        return tools;
    }

    private static NativeExtensionHttpDefinition ReadHttpDefinition(string toolName, JsonElement tool)
    {
        if (!tool.TryGetProperty("http", out var http) || http.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException($"http tool \"{toolName}\" requires http.method and http.url");
        }

        var method = ReadString(http, "method").Trim().ToUpperInvariant();
        if (method.Length == 0)
        {
            method = "GET";
        }

        var url = ReadString(http, "url").Trim();
        if (url.Length == 0)
        {
            throw new InvalidOperationException($"http tool \"{toolName}\" requires http.method and http.url");
        }

        var headers = new Dictionary<string, string>(StringComparer.Ordinal);
        if (http.TryGetProperty("headers", out var headersElement) &&
            headersElement.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in headersElement.EnumerateObject())
            {
                if (property.Value.ValueKind == JsonValueKind.String)
                {
                    headers[property.Name] = property.Value.GetString() ?? string.Empty;
                }
            }
        }

        JsonElement? body = null;
        if (http.TryGetProperty("body", out var bodyElement))
        {
            body = bodyElement.Clone();
        }

        return new NativeExtensionHttpDefinition(method, url, headers, body);
    }

}
