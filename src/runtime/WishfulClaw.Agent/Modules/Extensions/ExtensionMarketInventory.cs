using System.Text.Json.Nodes;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Infrastructure.Storage;

namespace WishfulClaw.Agent.Modules.Extensions;

/// <summary>
/// Partial of ExtensionManifestStore — 市场装的那些插件，账在 dshmarket 手里，我们只读。
///
/// ## 为什么单独一个文件
///
/// T-492 的病根在 <c>ExtensionStateStore.ListExtensionsCore</c>：它会把「磁盘上有目录、
/// 我们账里没条目」的插件按 <c>enabled:false</c> 落盘。市场侧车拷进来的插件从不经过
/// <c>install</c>，于是每一个都被我们补登记成「关着」—— dsh-boot-suite 在市场里明明是
/// 启用的（老大 2026-11-25 14:45 原话），我们却按关着处理，启动动画的插槽永远不生效。
///
/// 判据（谁算「市场装的」）放在这里独立成文，是因为它必须和 dshmarket 逐条对齐；
/// 混在 400 多行的状态管理里没人看得见，也没有地方写清楚「和上游哪一行对应」。
///
/// 判据原文：<c>dshmarket/lib/profile.js:56</c> 的 <c>readInstalled</c> ——
/// 读 <c>&lt;profile&gt;/package.json</c> 的 <c>dependencies</c>，排除
/// <c>INBOX_BUNDLES</c>（<c>profile.js:50</c>）。
/// </summary>
public static partial class ExtensionManifestStore
{
    /// <summary>
    /// dsh 档案模板自己装进来的 in-box bundle —— 市场从「已安装」列表里排除的那三个名字。
    /// 逐字照抄 dshmarket <c>lib/profile.js:50</c> 的 <c>INBOX_BUNDLES</c>：少一个就多认一个
    /// 假插件，多一个就把用户真装的社区包当成内置。
    /// </summary>
    private static readonly HashSet<string> MarketInboxBundles = new(StringComparer.Ordinal)
    {
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@deepseek-ai/dsh-headless",
    };

    /// <summary>
    /// 市场装进来的插件：**目录名 → npm 包名**。
    ///
    /// 判据与 dshmarket <c>readInstalled</c>（<c>lib/profile.js:56</c>）逐条一致：读
    /// <c>&lt;extensions&gt;/package.json</c> 的 <c>dependencies</c>，排除
    /// <see cref="MarketInboxBundles"/>。读不出来 ⇒ 空表（市场那边同样是 catch 后返回空），
    /// 绝不当成「全都是市场的」—— 那会把用户自研的插件一起排除出设置页。
    ///
    /// 带回包名是因为判「禁用」时市场用的是**包名**（`routes.js:1674`），只有目录名会对不上。
    /// </summary>
    private static Dictionary<string, string> ReadMarketInstalledPackages()
    {
        var packages = new Dictionary<string, string>(StringComparer.Ordinal);
        var manifestPath = Path.Combine(ExtensionsDirectory(), ProfilePackageFileName);
        if (!File.Exists(manifestPath))
        {
            return packages;
        }

        try
        {
            var root = JsonNode.Parse(File.ReadAllText(manifestPath));
            if (root?["dependencies"] is not JsonObject dependencies)
            {
                return packages;
            }

            foreach (var (name, _) in dependencies)
            {
                if (MarketInboxBundles.Contains(name))
                {
                    continue;
                }

                // npm 名 → 目录名：`@scope/name` 在 extensions/ 下叫 `name`。
                var slash = name.LastIndexOf('/');
                packages[slash >= 0 ? name[(slash + 1)..] : name] = name;
            }
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"extension market manifest unreadable error={ex.GetType().Name}: {ex.Message}");
        }

        return packages;
    }

    /// <summary>市场工作目录（`hot.js:90` 的 `HOT_DIR`）。</summary>
    private const string MarketStateDirectoryName = ".dsh-market";

    /// <summary>市场自己的状态文件（`hot.js:264` 的 `stateFile`）。</summary>
    private const string MarketStateFileName = "state.json";

    /// <summary>
    /// 市场记的「禁用项」，逐字照抄 dshmarket <c>readMarketState</c> 的那一段（<c>lib/hot.js:453</c>）：
    /// **只有 `disabled` 这个键不存在时**才回落到 `disabledSkins` —— 它有值哪怕是 `null`
    /// 也算「有这个字段」（`null` ⇒ 没有禁用项，不是回落）。
    ///
    /// 与 <c>extension-market-inventory.ts</c> 的 <c>readMarketDisabled</c> 同一口径，改一处必须改两处。
    /// 读不出来 ⇒ 空集合（市场那边同样是「没有禁用项」）。
    /// </summary>
    private static HashSet<string> ReadMarketDisabledKeys()
    {
        var keys = new HashSet<string>(StringComparer.Ordinal);
        var statePath = Path.Combine(ExtensionsDirectory(), MarketStateDirectoryName, MarketStateFileName);
        if (!File.Exists(statePath))
        {
            return keys;
        }

        try
        {
            if (JsonNode.Parse(File.ReadAllText(statePath)) is not JsonObject state)
            {
                return keys;
            }

            var raw = state.ContainsKey("disabled")
                ? state["disabled"]
                : state.ContainsKey("disabledSkins")
                    ? state["disabledSkins"]
                    : null;
            if (raw is not JsonArray items)
            {
                return keys;
            }

            foreach (var item in items)
            {
                if (item is JsonValue value &&
                    value.TryGetValue<string>(out var text) &&
                    !string.IsNullOrEmpty(text))
                {
                    keys.Add(text);
                }
            }
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"extension market state unreadable error={ex.GetType().Name}: {ex.Message}");
        }

        return keys;
    }
}
