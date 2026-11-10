// UI 侧清单归一：renderers / components / views / assets。从 ExtensionManifestNormalizer.cs 拆出来的。
//
// 拆的理由：这四段归一的是**界面资产**（谁能渲染什么、去哪拿文件、要不要落盘），
// 与主文件那半（tools / permissions / configSchema）没有任何共享判据 ——
// 前者关心「装得上装不上、跑不跑得起来」，后者关心「模型能调什么、能访问哪」。
// 改 UI 资产格式只碰这个文件，改工具契约只碰主文件。
//
// 用 partial：调用点全是同一个 ExtensionManifestStore.NormalizeManifestNode。
using System.Text.Json;
using System.Text.Json.Nodes;

namespace WishfulClaw.Agent.Modules.Extensions;

public static partial class ExtensionManifestStore
{
    private static JsonArray NormalizeRenderers(JsonElement root)
    {
        var result = new JsonArray();
        if (!root.TryGetProperty("renderers", out var renderers) || renderers.ValueKind != JsonValueKind.Array)
        {
            return result;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in renderers.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }
            var name = ReadString(item, "name").Trim();
            var entry = ReadString(item, "entry").Trim();
            if (name.Length == 0 || entry.Length == 0)
            {
                continue;
            }
            if (!seen.Add(name))
            {
                throw new InvalidOperationException($"duplicate renderer name: {name}");
            }
            result.Add((JsonNode?)new JsonObject
            {
                ["name"] = name,
                ["type"] = "html",
                ["entry"] = entry
            });
        }
        return result;
    }

    private static JsonArray NormalizeComponents(JsonElement root)
    {
        var result = new JsonArray();
        if (!root.TryGetProperty("components", out var components) || components.ValueKind != JsonValueKind.Array)
        {
            return result;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in components.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }
            var name = ReadString(item, "name").Trim();
            var entry = ReadString(item, "entry").Trim();
            if (name.Length == 0 || entry.Length == 0)
            {
                continue;
            }
            if (!seen.Add(name))
            {
                throw new InvalidOperationException($"duplicate component name: {name}");
            }
            var component = new JsonObject
            {
                ["name"] = name,
                ["type"] = "html",
                ["entry"] = entry
            };
            AddOptionalString(component, item, "title");
            AddOptionalString(component, item, "description");
            result.Add((JsonNode?)component);
        }
        return result;
    }

    /// <summary>
    /// 归一 `views[]`（S-240）。**这是本迭代最容易漏的一处**：白名单不输出，渲染端就永远看不到
    /// （`extension/list` 返回的就是这个 JsonObject，不是原文件）。
    /// </summary>
    private static JsonArray NormalizeViews(JsonElement root, string extensionDir)
    {
        var result = new JsonArray();
        if (!root.TryGetProperty("views", out var viewsElement) || viewsElement.ValueKind != JsonValueKind.Array)
        {
            return result;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in viewsElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var viewId = ReadString(item, "id").Trim();
            if (!ViewIdRegex().IsMatch(viewId))
            {
                throw new InvalidOperationException("invalid extension view id");
            }
            if (!seen.Add(viewId))
            {
                throw new InvalidOperationException($"duplicate view id: {viewId}");
            }

            var title = ReadString(item, "title").Trim();
            if (title.Length == 0)
            {
                title = viewId;
            }

            var view = new JsonObject
            {
                ["id"] = viewId,
                ["title"] = title,
                ["entry"] = ValidateManifestEntry(
                    extensionDir, ReadString(item, "entry"), $"view \"{viewId}\""),
                // 本迭代只有独立窗口；panel 要动 activeNavItem 那套陈旧路由，不碰。
                ["mode"] = "window"
            };

            if (item.TryGetProperty("nav", out var nav) && nav.ValueKind == JsonValueKind.Object)
            {
                var navNode = new JsonObject { ["order"] = ReadInt(nav, "order", 100) };
                AddOptionalString(navNode, nav, "label");
                view["nav"] = navNode;
            }

            if (item.TryGetProperty("window", out var window) && window.ValueKind == JsonValueKind.Object)
            {
                var windowNode = new JsonObject();
                AddOptionalPositiveInt(windowNode, window, "width");
                AddOptionalPositiveInt(windowNode, window, "height");
                AddOptionalPositiveInt(windowNode, window, "minWidth");
                AddOptionalPositiveInt(windowNode, window, "minHeight");
                if (window.TryGetProperty("resizable", out var resizable) &&
                    resizable.ValueKind is JsonValueKind.True or JsonValueKind.False)
                {
                    windowNode["resizable"] = resizable.GetBoolean();
                }
                if (windowNode.Count > 0)
                {
                    view["window"] = windowNode;
                }
            }

            result.Add((JsonNode?)view);
        }
        return result;
    }

    /// <summary>归一 `assets[]`（S-240）。只有 id 与 optional，URL / 体积 / 哈希归主程序内置表。</summary>
    private static JsonArray NormalizeAssets(JsonElement root)
    {
        var result = new JsonArray();
        if (!root.TryGetProperty("assets", out var assetsElement) || assetsElement.ValueKind != JsonValueKind.Array)
        {
            return result;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in assetsElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var assetId = ReadString(item, "id").Trim();
            if (assetId.Length == 0)
            {
                throw new InvalidOperationException("extension asset id is required");
            }
            if (!seen.Add(assetId))
            {
                throw new InvalidOperationException($"duplicate asset id: {assetId}");
            }

            var asset = new JsonObject { ["id"] = assetId };
            if (ReadBool(item, "optional", false))
            {
                asset["optional"] = true;
            }
            result.Add((JsonNode?)asset);
        }
        return result;
    }

}
