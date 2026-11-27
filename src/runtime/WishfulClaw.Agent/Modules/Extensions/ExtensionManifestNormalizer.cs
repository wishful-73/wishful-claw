// 500 行豁免（2026-11-10，行数以实际为准）：AGENTS.md §大文件拆分 第 5 条「拆得动，但代价大于收益」。
//
// 本文件是**清单字段的白名单**：每一项都在决定「这个字段认不认、缺了填什么、类型不对怎么办」，
// 而这个决定直接生效于磁盘上的 extension.json（用户手写的、旧实现那边产出的、老版本留下的）。
// 白名单的价值在于**在一个地方看全所有被接受的字段**；拆成 Fill / Coerce / Sanitize / Legacy
// 四份后，同一个字段的「缺省 + 纠正 + 清洗」会落到不同文件里，改一处必须四处对齐，
// 而漏掉一处的症状是「某个清单装上了但字段静默丢失」—— 没有报错，只有行为不对。
//
// 已按职责拆出的部分：UI 侧资产归一（renderers / components / views / assets）
// → ExtensionManifestNormalizer.Ui.cs
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Modules.Extensions;

/// <summary>
/// Partial of ExtensionManifestStore — JsonNode manifest normalization
/// </summary>
public static partial class ExtensionManifestStore
{
    // ── Manifest normalization (JsonNode-based, for List/Install/Update) ──

    private static JsonObject ReadNormalizedManifestNode(string extensionDir)
    {
        var manifestPath = Path.Combine(extensionDir, ExtensionManifestFileName);
        using var document = ReadManifestDocument(manifestPath);
        return NormalizeManifestNode(document.RootElement, extensionDir);
    }

    private static JsonObject NormalizeManifestNode(JsonElement root, string extensionDir)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException("extension.json must contain an object");
        }

        if (ReadInt(root, "schemaVersion", 0) != 1)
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

        var tools = NormalizeTools(root);
        var views = NormalizeViews(root, extensionDir);
        // S-240：放宽为零工具插件合法（纯 UI 插件只声明 views），但两者不能都空。
        // 注意这里必须抛错而不是放过 —— ListExtensionsCore 的 catch 只记 Warn 后 continue，
        // 放过一个什么都没有的插件等于让它静默消失，用户装了看不见。
        // T-389：dsh 形态的插件本来就没有 tools/views（宿主半是 cordis 的 entry，
        // 浏览器半是 dshClientEntry），不认它就会被上面那句静默吃掉 —— 实测市场插件
        // 装完 list 为空，就卡在这里。
        if (tools.Count == 0 && views.Count == 0 && !IsDshPluginManifest(root))
        {
            throw new InvalidOperationException("extension must define at least one tool or view");
        }
        var entry = ReadOptionalString(root, "entry");
        // T-297：cordis 与 js 一样靠 entry 指向真正的加载入口，缺了就只存了个空壳。
        if ((ToolsContainKind(tools, "js") || ToolsContainKind(tools, "cordis")) && string.IsNullOrWhiteSpace(entry))
        {
            throw new InvalidOperationException("extension entry is required for js/cordis tools");
        }

        var manifest = new JsonObject
        {
            ["schemaVersion"] = 1,
            ["id"] = id,
            ["name"] = name,
            ["version"] = version,
            ["tools"] = tools
        };

        if (views.Count > 0)
        {
            manifest["views"] = views;
        }
        var assets = NormalizeAssets(root);
        if (assets.Count > 0)
        {
            manifest["assets"] = assets;
        }

        if (ReadOptionalString(root, "description") is { Length: > 0 } description)
        {
            manifest["description"] = description;
        }
        if (entry is { Length: > 0 })
        {
            manifest["entry"] = entry;
        }

        var configSchema = NormalizeConfigSchema(root);
        if (configSchema.Count > 0)
        {
            manifest["configSchema"] = configSchema;
        }

        var network = NormalizeNetworkPermissions(root);
        if (network.Count > 0)
        {
            manifest["permissions"] = new JsonObject { ["network"] = network };
        }

        // T-459：安装来源（`{ kind: registry|git|tarball|path, spec }`）。
        // 安装器一直往 extension.json 里写这字段，但这个白名单以前没透 —— 于是设置面板
        // 看不到「从哪儿装的」，也就无从「按原来源更新」。缺失时整段不出，不补假值。
        if (root.TryGetProperty("source", out var source) &&
            source.ValueKind == JsonValueKind.Object)
        {
            manifest["source"] = JsonNode.Parse(source.GetRawText());
        }

        var renderers = NormalizeRenderers(root);
        if (renderers.Count > 0)
        {
            manifest["renderers"] = renderers;
        }

        var components = NormalizeComponents(root);
        if (components.Count > 0)
        {
            manifest["components"] = components;
        }

        // T-389：dsh 形态的三个字段原样透传 —— 渲染端的客户端加载器靠 dshClientEntry
        // 找浏览器半、靠 dshBundle 找注入补丁；归一化时抹掉就等于装了个空壳。
        if (ReadOptionalString(root, "dshClientEntry") is { Length: > 0 } dshClientEntry)
        {
            manifest["dshClientEntry"] = dshClientEntry;
        }
        if (HasObjectProperty(root, "dshClient"))
        {
            manifest["dshClient"] = JsonNode.Parse(root.GetProperty("dshClient").GetRawText());
        }
        if (HasObjectProperty(root, "dshBundle"))
        {
            manifest["dshBundle"] = JsonNode.Parse(root.GetProperty("dshBundle").GetRawText());
        }

        return manifest;
    }

    /// <summary>
    /// 这份清单是不是 dsh 形态的插件（T-389）。
    ///
    /// dsh 插件没有我们的 tools/views：宿主半是 cordis 的 <c>entry</c>，浏览器半是
    /// <c>dshClientEntry</c>，注入补丁在 <c>dshBundle</c>。
    /// </summary>
    private static bool IsDshPluginManifest(JsonElement root) =>
        ReadOptionalString(root, "dshClientEntry") is { Length: > 0 } ||
        HasObjectProperty(root, "dshClient") ||
        HasObjectProperty(root, "dshBundle") ||
        HasKnownInstallSource(root);

    /// <summary>
    /// 清单里有没有安装器写下的来源标记（T-482）。
    ///
    /// 纯 host 半的 dsh 插件（agent 自造插件的最常见形态）既没有 <c>dshClientEntry</c> 也没有
    /// <c>dshBundle</c>，能证明「这不是空壳」的只有 <c>entry</c> 与安装器收尾时写下的
    /// <c>source: { kind, spec }</c>。少了这条判据，它在归一化处被判成空壳：列表里静默消失
    /// （ListExtensionsCore 只记 Warn 后 continue），卸载还会回
    /// <c>extension must define at least one tool or view</c> —— 装了删不掉。
    ///
    /// 认 <c>source.kind</c> 而不是认 <c>entry</c>：老格式的空壳插件同样有 entry，放宽到 entry
    /// 就等于把 S-240 那道守卫拆了。
    /// </summary>
    private static bool HasKnownInstallSource(JsonElement root)
    {
        if (!root.TryGetProperty("source", out var source) || source.ValueKind != JsonValueKind.Object)
        {
            return false;
        }
        var kind = ReadString(source, "kind").Trim();
        return kind is "registry" or "path" or "git" or "tarball";
    }

    private static bool HasObjectProperty(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Object;

    private static JsonArray NormalizeConfigSchema(JsonElement root)
    {
        var result = new JsonArray();
        if (!root.TryGetProperty("configSchema", out var schema) || schema.ValueKind != JsonValueKind.Array)
        {
            return result;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in schema.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var key = ReadString(item, "key").Trim();
            var label = ReadString(item, "label").Trim();
            if (label.Length == 0)
            {
                label = key;
            }
            if (key.Length == 0 || label.Length == 0)
            {
                continue;
            }
            if (!seen.Add(key))
            {
                throw new InvalidOperationException($"duplicate config key: {key}");
            }

            var field = new JsonObject
            {
                ["key"] = key,
                ["label"] = label,
                ["type"] = ReadString(item, "type") == "secret" ? "secret" : "text"
            };
            if (ReadBool(item, "required", false))
            {
                field["required"] = true;
            }
            AddOptionalString(field, item, "description");
            AddOptionalString(field, item, "placeholder");
            AddOptionalString(field, item, "defaultValue");
            result.Add((JsonNode?)field);
        }

        return result;
    }

    private static JsonArray NormalizeTools(JsonElement root)
    {
        // S-240：tools 允许整体省略（纯 UI 插件）。「至少一项」在 NormalizeManifestNode 里统一判。
        if (!root.TryGetProperty("tools", out var toolsElement) || toolsElement.ValueKind != JsonValueKind.Array)
        {
            return new JsonArray();
        }

        var result = new JsonArray();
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
            JsonObject tool;
            if (kind == "js")
            {
                var handler = ReadString(item, "handler").Trim();
                if (handler.Length == 0)
                {
                    throw new InvalidOperationException($"js tool \"{name}\" requires handler");
                }

                tool = new JsonObject
                {
                    ["name"] = name,
                    ["description"] = ReadOptionalString(item, "description") ?? name,
                    ["inputSchema"] = item.TryGetProperty("inputSchema", out var jsInputSchema) &&
                        jsInputSchema.ValueKind == JsonValueKind.Object
                            ? CloneElement(jsInputSchema)
                            : new JsonObject { ["type"] = "object" },
                    ["kind"] = "js",
                    ["handler"] = handler
                };
            }
            else if (kind == "http")
            {
                tool = new JsonObject
                {
                    ["name"] = name,
                    ["description"] = ReadOptionalString(item, "description") ?? name,
                    ["inputSchema"] = item.TryGetProperty("inputSchema", out var inputSchema) &&
                        inputSchema.ValueKind == JsonValueKind.Object
                            ? CloneElement(inputSchema)
                            : new JsonObject { ["type"] = "object" },
                    ["kind"] = "http",
                    ["http"] = NormalizeHttpDefinition(name, item)
                };
            }
            else if (kind == "cordis")
            {
                // T-297 裁定点 3(b)：单独一个 kind，面板能一眼看出「这个工具来自哪个 Cordis 插件包」。
                // 执行不在 C# 侧做，本字段只负责「能被发现、能显示 schema」；真正的 tools.register
                // 收割在 sidecar 的 extension-js-runtime 里做（见 T-297 落点 1）。
                tool = new JsonObject
                {
                    ["name"] = name,
                    ["description"] = ReadOptionalString(item, "description") ?? name,
                    ["inputSchema"] = item.TryGetProperty("inputSchema", out var cordisInputSchema) &&
                        cordisInputSchema.ValueKind == JsonValueKind.Object
                            ? CloneElement(cordisInputSchema)
                            : new JsonObject { ["type"] = "object" },
                    ["kind"] = "cordis"
                };
                if (ReadOptionalString(item, "package") is { Length: > 0 } package)
                {
                    tool["package"] = package;
                }
            }
            else
            {
                throw new InvalidOperationException($"tool \"{name}\" kind must be \"http\", \"js\" or \"cordis\"");
            }
            if (item.TryGetProperty("readOnly", out var readOnly) &&
                readOnly.ValueKind is JsonValueKind.True or JsonValueKind.False)
            {
                tool["readOnly"] = readOnly.GetBoolean();
            }
            result.Add((JsonNode?)tool);
        }

        return result;
    }

    private static JsonObject NormalizeHttpDefinition(string toolName, JsonElement tool)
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

        var result = new JsonObject
        {
            ["method"] = method,
            ["url"] = url
        };

        if (http.TryGetProperty("headers", out var headers) && headers.ValueKind == JsonValueKind.Object)
        {
            var headerObject = new JsonObject();
            foreach (var property in headers.EnumerateObject())
            {
                if (property.Value.ValueKind == JsonValueKind.String)
                {
                    headerObject[property.Name] = property.Value.GetString() ?? string.Empty;
                }
            }
            if (headerObject.Count > 0)
            {
                result["headers"] = headerObject;
            }
        }

        if (http.TryGetProperty("body", out var body))
        {
            result["body"] = CloneElement(body);
        }

        return result;
    }

    private static bool ToolsContainKind(JsonArray tools, string kind)
    {
        foreach (var item in tools)
        {
            if (item is JsonObject tool &&
                tool.TryGetPropertyValue("kind", out var kindNode) &&
                string.Equals(kindNode?.GetValue<string>(), kind, StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    private static JsonArray NormalizeNetworkPermissions(JsonElement root)
    {
        var result = new JsonArray();
        if (!root.TryGetProperty("permissions", out var permissions) ||
            permissions.ValueKind != JsonValueKind.Object ||
            !permissions.TryGetProperty("network", out var network) ||
            network.ValueKind != JsonValueKind.Array)
        {
            return result;
        }

        foreach (var item in network.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String &&
                item.GetString() is { } value &&
                value.Trim().Length > 0)
            {
                result.Add((JsonNode?)JsonValue.Create(value.Trim()));
            }
        }
        return result;
    }

    private static void AddOptionalPositiveInt(JsonObject target, JsonElement source, string name)
    {
        if (source.TryGetProperty(name, out var value) &&
            value.ValueKind == JsonValueKind.Number &&
            value.TryGetInt32(out var number) &&
            number > 0)
        {
            target[name] = number;
        }
    }

}
