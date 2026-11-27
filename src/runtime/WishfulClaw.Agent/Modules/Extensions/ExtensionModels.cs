/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Text.Json;

namespace WishfulClaw.Agent.Modules.Extensions;

public sealed record NativeExtensionToolExecutionResult(bool Success, string? Content, string? Error);

public sealed record NativeExtensionInstance(
    string Id,
    bool Enabled,
    IReadOnlyDictionary<string, string> Config,
    NativeExtensionManifest Manifest);

public sealed record NativeExtensionManifest(
    int SchemaVersion,
    string Id,
    string Name,
    string Version,
    IReadOnlyList<NativeExtensionConfigField> ConfigSchema,
    IReadOnlyList<string> NetworkPermissions,
    IReadOnlyList<NativeExtensionToolDefinition> Tools,
    IReadOnlyList<NativeExtensionViewDefinition> Views,
    IReadOnlyList<NativeExtensionAssetDefinition> Assets);

/// <summary>
/// 插件视图（S-240）。只保留主程序真正要用的字段：
/// 导轨显示名 / 排序 / 窗口尺寸交给渲染端在原生 manifest 里取，这里只为「两份模型不漂移」留最小集。
/// </summary>
public sealed record NativeExtensionViewDefinition(
    string Id,
    string Title,
    string Entry,
    int NavOrder);

/// <summary>
/// 需要下载的资产声明（S-240 起，T-186 扩容）。
///
/// **自描述**：插件自己带 name / desc / kind / size / sha256 / urls，
/// 主程序只做通用下载器，不再维护任何「某个插件专属资产」的内置表。
///
/// 向后兼容：老清单只写 `{ id, optional }`，此时 <see cref="Urls"/> 为空，
/// 资产目录会回退到内置表按 id 查（迁移期用，新插件不要这么写）。
/// </summary>
/// <param name="Id">全局唯一资产 id，同时是落盘相对路径（`asr/qwen3-asr` → `asr/qwen3-asr`）。</param>
/// <param name="Optional">缺省是否可缺省 —— 界面据此决定「未下载」是警告还是错误。</param>
/// <param name="Name">界面显示名。空则回退成 id。</param>
/// <param name="Desc">一句话说明。</param>
/// <param name="Kind">`binary` / `data`，只影响界面措辞。</param>
/// <param name="Size">字节数。**必须实测**，填估算值会让进度条永远到不了 100%。</param>
/// <param name="Sha256">小写十六进制。为空表示不校验（仅限确实拿不到哈希的源）。</param>
/// <param name="Urls">按顺序回退的下载地址，至少一条；为空表示走内置表（老格式）。</param>
/// <param name="OwnerId">
/// 声明这个资产的插件 id（T-186）。**由主程序填，不信清单自报** ——
/// 渲染层要靠它把「某插件的资产」筛出来，自报的话插件能抢别人的资产条目。
/// </param>
public sealed record NativeExtensionAssetDefinition(
    string Id,
    bool Optional,
    string Name = "",
    string Desc = "",
    string Kind = "binary",
    long Size = 0,
    string Sha256 = "",
    IReadOnlyList<string>? Urls = null,
    string OwnerId = "")
{
    /// <summary>永不为 null 的地址列表 —— 免掉每个调用点都要判空。</summary>
    public IReadOnlyList<string> UrlList => Urls ?? [];

    /// <summary>是否自带下载地址（新格式）。老格式没有，需要回退内置表。</summary>
    public bool IsSelfDescribing => UrlList.Count > 0;
}

public sealed record NativeExtensionConfigField(
    string Key,
    string Type,
    string? DefaultValue);

public sealed record NativeExtensionToolDefinition(
    string Name,
    string Kind,
    NativeExtensionHttpDefinition? Http,
    string? Handler);

public sealed record NativeExtensionHttpDefinition(
    string Method,
    string Url,
    IReadOnlyDictionary<string, string> Headers,
    JsonElement? Body);
