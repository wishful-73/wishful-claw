/*
 * 插件资产目录（S-242 起，T-186 改成可汇聚）。
 *
 * 目录 = **内置表 ∪ 已装插件声明的资产**。内置表只剩基座验收用的样例条目；
 * 真正的资产（引擎、模型、数据包）由插件自己的 `extension.json` 声明 ——
 * 主程序只当通用下载器，不再维护任何「某个插件专属资产」的硬编码。
 *
 * 老格式（清单里只写 `{ id, optional }`）仍然认：那种写法没有 urls，
 * 按 id 回退内置表查地址。迁移期兼容，新插件别这么写。
 */

using WishfulClaw.Agent.Modules.Extensions;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent.Modules.PluginAssets;

/// <summary>目录表的一条。**有效来源是插件清单**，内置表只剩验收样例。</summary>
public sealed record PluginAssetCatalogEntry(
    string Id,
    string Name,
    string Desc,
    string Kind,
    long Size,
    string Sha256,
    IReadOnlyList<string> Urls,
    string OwnerId = "");

/// <summary>目录表对渲染端的投影。**不含 url 与 sha256** —— 插件不该看见真实地址。</summary>
public sealed record PluginAssetPublicEntry(
    string Id,
    string Name,
    string Desc,
    string Kind,
    long Size,
    string OwnerId = "");

/// <summary>
/// 内置资产表 + 合并逻辑。
///
/// ⚠️ 填表纪律：**size 与 sha256 必须实测**，不许先填估算值。
/// 假哈希比没有哈希更危险 —— 校验永远失败，用户看到的是「文件损坏」，实际是表的错。
/// </summary>
public static class PluginAssetCatalog
{
    /// <summary>解析缓存的有效期。改插件不需要重启壳，但要给界面一点反应时间。</summary>
    private const long ResolveTtlMs = 2000;

    private static readonly Lock ResolveSync = new();
    private static IReadOnlyList<PluginAssetCatalogEntry>? _cached;
    private static long _cachedAt;

    /// <summary>内置条目。只有基座验收样例 —— 业务资产一律由插件声明。</summary>
    public static IReadOnlyList<PluginAssetCatalogEntry> Entries { get; } =
    [
        new PluginAssetCatalogEntry(
            Id: "demo/logo.png",
            Name: "示例资产（基座验收）",
            Desc: "插件基座验收用的示例文件：点一次就能跑通下载、校验、就绪全程，随时可删。",
            Kind: "data",
            Size: 472158,
            Sha256: "e1c78216baed078fe5507bf3b350b93a0cb9546768c0da3405020752c05999cd",
            Urls: ["https://wishful-claw.work/logo.png"]),
    ];

    /// <summary>
    /// 当前生效的目录（带 2 秒缓存）。**每次调用都可能扫盘**，所以别在循环里调。
    /// </summary>
    public static IReadOnlyList<PluginAssetCatalogEntry> Resolve()
    {
        lock (ResolveSync)
        {
            var now = Environment.TickCount64;
            if (_cached is not null && now - _cachedAt < ResolveTtlMs)
            {
                return _cached;
            }
            _cached = Merge(ExtensionManifestStore.CollectAssetDeclarations());
            _cachedAt = now;
            return _cached;
        }
    }

    /// <summary>装/卸插件后主动失效缓存（不必等 TTL 过期）。</summary>
    public static void Invalidate()
    {
        lock (ResolveSync)
        {
            _cached = null;
            _cachedAt = 0;
        }
    }

    /// <summary>
    /// 内置表 ∪ 插件声明。同 id **以插件声明为准** —— 插件自己知道自己发的是哪版；
    /// 内置表只是给「老格式只写 id」兜底的。
    ///
    /// 顺序保持稳定：内置条目位置不动，新声明的追加在后面，避免界面跳动。
    /// </summary>
    public static IReadOnlyList<PluginAssetCatalogEntry> Merge(
        IReadOnlyList<NativeExtensionAssetDefinition> declared)
    {
        var list = new List<PluginAssetCatalogEntry>(Entries);
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        for (var i = 0; i < list.Count; i++) index[list[i].Id] = i;

        foreach (var asset in declared)
        {
            PluginAssetCatalogEntry entry;
            if (asset.IsSelfDescribing)
            {
                entry = new PluginAssetCatalogEntry(
                    asset.Id,
                    asset.Name.Length > 0 ? asset.Name : asset.Id,
                    asset.Desc,
                    asset.Kind,
                    asset.Size,
                    asset.Sha256,
                    asset.UrlList,
                    asset.OwnerId);
            }
            else if (index.TryGetValue(asset.Id, out var builtin))
            {
                // 老格式且内置表认识这个 id：条目不重复，什么都不用做
                _ = builtin;
                continue;
            }
            else
            {
                // 说清了要用资产，却没给地址，内置表也没有 ⇒ 下不了，如实提醒
                WorkerLog.Warn($"asset declared without urls and not builtin id={asset.Id}");
                continue;
            }

            if (index.TryGetValue(entry.Id, out var at))
            {
                list[at] = entry;
            }
            else
            {
                index[entry.Id] = list.Count;
                list.Add(entry);
            }
        }

        return list;
    }

    /// <summary>目录表 → 渲染端可见投影（**去掉 url / sha256**，插件看不见地址）。</summary>
    public static PluginAssetPublicEntry ToPublic(PluginAssetCatalogEntry entry) =>
        new(entry.Id, entry.Name, entry.Desc, entry.Kind, entry.Size, entry.OwnerId);

    public static PluginAssetCatalogEntry? Find(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        if (key.Length == 0) return null;
        return Resolve().FirstOrDefault(e => e.Id == key);
    }

    /// <summary>
    /// 资产 id → 落盘相对路径。按命名空间建目录：`asr/qwen3-asr` → `asr/qwen3-asr`。
    /// 空段丢弃，避免 `a//b` 这种 id 在 Windows 上造出意外层级。
    /// </summary>
    public static string ResolveRelativePath(string id) =>
        string.Join(Path.DirectorySeparatorChar,
            id.Split('/')
              .Select(s => s.Trim())
              .Where(s => s.Length > 0));
}
