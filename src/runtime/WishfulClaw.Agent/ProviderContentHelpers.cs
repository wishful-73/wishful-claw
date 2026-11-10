// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。两组同质职责：图片侧（`DetectImageMediaTypeFromBase64` / `ResolveSupportedImageMediaType` / `NormalizeDeclaredMediaType` / `BuildSendableImage` / `WriteDataUrlUtf8`）与工具结果侧（`IsSendableImageBlock` / `SendableImageUrl` 等）混在一个静态类里。
// 拆分方向：`ProviderImageContent.cs`（图片识别与 data-url 写出）与 `ProviderToolContent.cs`（工具结果整形），类已是 `public static`，拆成 partial 不需要动调用方。
// 未拆原因：两组共用 `warn` 上报约定，先把上报抽出再搬。
using System.Buffers;
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// Image and tool result content helpers.
/// </summary>
public static class ProviderContentHelpers
{
    // ── Image helpers ──

    /// <summary>
    /// 上游共同接受的图像 mime（S-246）。
    ///
    /// 这是四家（OpenAI / Anthropic / Gemini / 主流中转）的交集，不是某一家的完整能力表。
    /// 用途只有一个：**组包时把上游一定收不了的类型挡在请求体外**。
    ///
    /// 为什么要有这份名单 —— 修复前，请求体里的 mime 直接取自块上声明的 `mediaType`，
    /// 而声明可能来自文件扩展名（`ImageFileProbe` 认为 `.bmp → image/bmp`，那是正确的
    /// 「这是什么格式」，但它不代表上游会收）、来自渠道侧探测、来自历史里落库的旧块。
    /// 只要有一环把 bmp / svg 这类格式送出去，上游就回 400 `unsupported image`；
    /// 而那个 image 块在会话历史里，**每一轮请求都会重发** ⇒ 整个会话在清空历史前永久不可用。
    ///
    /// 所以判据放在最靠近出口的地方：字节是什么（嗅探）说了算，白名单说了算。
    /// </summary>
    public static readonly IReadOnlySet<string> SupportedImageMediaTypes =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/gif"
        };

    // 魔数常量。写成静态数组而不是内联 collection expression ——
    // `span.SequenceEqual([0x89, …])` 会被推断成 int[]，编译不过（S-246 实测）。
    private static readonly byte[] PngMagic = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    private static readonly byte[] TiffLittleEndianMagic = [0x49, 0x49, 0x2A, 0x00];
    private static readonly byte[] TiffBigEndianMagic = [0x4D, 0x4D, 0x00, 0x2A];

    public static string StripDataUrlPrefix(string? value)    {
        var trimmed = value?.Trim() ?? string.Empty;
        var marker = ";base64,";
        var markerIndex = trimmed.IndexOf(marker, StringComparison.OrdinalIgnoreCase);
        return markerIndex >= 0 ? trimmed[(markerIndex + marker.Length)..] : trimmed;
    }

    /// <summary>
    /// T-048（2026-11-05）：<see cref="StripDataUrlPrefix(string?)"/> 的**零分配**版本。
    ///
    /// 为什么必须有这一版：string 版的 `value?.Trim()` 在无空白时虽返回原引用，但
    /// `trimmed[(markerIndex + marker.Length)..]` 的切片**必然新建一份 string** ——
    /// 一张 600 KB 的截图 base64，每剥一次前缀就整段复制 600 KB。
    ///
    /// 而这条函数在**组包热路径**上每张图要跑两遍：
    /// `DetectImageMediaTypeFromBase64`（只看前 64 字符）与
    /// `ImageFileProbe.HasCompleteContainerInBase64`（只看头部 16 + 尾部一个窗口）。
    /// 实测两者合计贡献了组包分配放大的主要份额 —— 见
    /// `tests/WishfulClaw.RequestBuildAllocationRegressionTests` 的 10.26x。
    ///
    /// 判据与 string 版**逐字一致**（同 marker、同忽略大小写、同样只在命中时切），
    /// 差别只是全程走 `ReadOnlySpan<char>`，不产生任何堆分配。
    /// </summary>
    public static ReadOnlySpan<char> StripDataUrlPrefixSpan(ReadOnlySpan<char> value)
    {
        // span 版 Trim 是切片，零分配；string 版的 Trim 在有空白时返回新串。
        value = value.Trim();
        var markerIndex = value.IndexOf(Marker, StringComparison.OrdinalIgnoreCase);
        return markerIndex >= 0 ? value[(markerIndex + Marker.Length)..] : value;
    }

    private const string Marker = ";base64,";

    /// <summary>
    /// 按字节嗅探图像格式 —— **只回答「这是什么」，不回答「上游要不要」**（S-246）。
    ///
    /// 与 <see cref="SupportedImageMediaTypes"/> 分工明确：这里认得出的格式越多越好，
    /// 包括上游不收的那几种（bmp / tiff / ico / svg）。认出来才有机会把它们拦下；
    /// 认不出就只能信声明，而声明恰恰是最容易错的一环。
    ///
    /// 前面几个格式沿用原实现（S-145）的 base64 前缀判据；gif / bmp / tiff / ico / svg
    /// 是 S-246 补的 —— 缺了它们，脏块会落进 `?? "image/png"` 的兜底分支，被贴上 png 标签发出去。
    /// </summary>
    public static string? DetectImageMediaTypeFromBase64(string? imageBase64)
    {        var normalized = StripDataUrlPrefixSpan(imageBase64).Trim();
        if (normalized.Length < 8)
        {
            return null;
        }

        // base64 前 4 字符 = 前 3 字节，完全确定。取 64 字符（48 字节）：
        // 既能覆盖 PNG / RIFF-WEBP 这类「签名不在偏移 0」的容器，
        // 也够看清 SVG 前面的 `<?xml version="1.0"?>` 声明（S-246 实测 18 字节不够）。
        //
        // T-048：这里全程走 span + stackalloc，不产生堆分配。原写法
        // `normalized[..take].Replace('-','+').Replace('_','/')` 会连续新建两个 string ——
        // 虽然只有 64 字符，但这条函数每次组包都会对每张图调用一次，能省就省。
        const int prefixChars = 64;
        var take = Math.Min(normalized.Length, prefixChars);
        take -= take % 4;
        if (take < 8)
        {
            take = 8;
        }

        Span<char> slice = stackalloc char[take];
        for (var i = 0; i < take; i++)
        {
            // base64url 变体（`-` / `_`）先归一回标准字母表，否则 Convert 会抛。
            var c = normalized[i];
            slice[i] = c switch { '-' => '+', '_' => '/', _ => c };
        }

        // `Convert.FromBase64String` 只收 string，用它就还得把 64 字符转回 string。
        // `TryFromBase64Chars` 直接吃 span，才是真正零分配的那条路。
        Span<byte> headBuffer = stackalloc byte[prefixChars / 4 * 3];
        if (!Convert.TryFromBase64Chars(slice, headBuffer, out var headLength))
        {
            return null;
        }

        var span = headBuffer[..headLength];

        if (span.Length >= 8 && span[..8].SequenceEqual(PngMagic))
        {
            return "image/png";
        }
        if (span.Length >= 3 && span[0] == 0xFF && span[1] == 0xD8 && span[2] == 0xFF)
        {
            return "image/jpeg";
        }
        if (span.Length >= 12 && span[..4].SequenceEqual("RIFF"u8) && span[8..12].SequenceEqual("WEBP"u8))
        {
            return "image/webp";
        }
        if (span.Length >= 6 &&
            (span[..6].SequenceEqual("GIF87a"u8) || span[..6].SequenceEqual("GIF89a"u8)))
        {
            return "image/gif";
        }
        if (span.Length >= 2 && span[0] == (byte)'B' && span[1] == (byte)'M')
        {
            return "image/bmp";
        }
        if (span.Length >= 4 &&
            (span[..4].SequenceEqual(TiffLittleEndianMagic) || span[..4].SequenceEqual(TiffBigEndianMagic)))
        {
            return "image/tiff";
        }
        if (span.Length >= 4 && span[0] == 0x00 && span[1] == 0x00 && span[2] == 0x01 && span[3] == 0x00)
        {
            return "image/x-icon";
        }

        return DetectTextImageFormat(span);
    }

    /// <summary>
    /// SVG 是文本，没有二进制签名 —— 按「开头的可打印字节」认。认得出来是为了能拦：
    /// 上游一律不收 `<svg>`，而历史里落过一张 svg，同样会每轮 400。
    /// </summary>
    private static string? DetectTextImageFormat(ReadOnlySpan<byte> head)
    {
        foreach (var b in head)
        {
            // 有任何控制字节（除常见的 \t \r \n）就不是文本图，别猜。
            if (b == 0)
            {
                return null;
            }
            if (b < 0x09 || (b > 0x0D && b < 0x20))
            {
                return null;
            }
        }

        var text = Encoding.UTF8.GetString(head).TrimStart('\uFEFF', ' ', '\t', '\r', '\n');
        if (text.StartsWith("<svg", StringComparison.OrdinalIgnoreCase) ||
            (text.StartsWith("<?xml", StringComparison.OrdinalIgnoreCase) &&
             head.IndexOf("<svg"u8) >= 0))
        {
            return "image/svg+xml";
        }

        return null;
    }

    /// <summary>
    /// declared 的归一：大小写、`image/jpg` 这个非标准但常见的写法。
    /// 归一后**不判可行** —— 可行性只由 <see cref="SupportedImageMediaTypes"/> 决定。
    /// </summary>
    private static string? NormalizeDeclaredMediaType(string? declared)
    {
        var trimmed = declared?.Trim();
        if (string.IsNullOrEmpty(trimmed))
        {
            return null;
        }

        // 有些来源带 charset 之类的参数（`image/png; charset=binary`），只取 mime 主体。
        var semicolon = trimmed.IndexOf(';');
        if (semicolon >= 0)
        {
            trimmed = trimmed[..semicolon].Trim();
        }

        return trimmed.Equals("image/jpg", StringComparison.OrdinalIgnoreCase)
            ? "image/jpeg"
            : trimmed.ToLowerInvariant();
    }

    /// <summary>
    /// **组包前的唯一闸门（S-246）**：这个 image 块能不能以 base64 形式出门，出门该贴什么 mime。
    ///
    /// 顺序是「事实优先于声明」：
    /// <list type="number">
    /// <item>嗅探出真实格式 ⇒ 以嗅探为准（声明的 bmp 字节被标成 png，这里按 bmp 判，随后被白名单拦下）；</item>
    /// <item>**嗅探不出 ⇒ 一律丢块**（S-264 收严；修前这里回落信任声明，见方法内注释）；</item>
    /// <item>嗅探出但不在白名单 ⇒ 同样丢块。</item>
    /// </list>
    ///
    /// 返回 <c>null</c> 不等于「图没了」：<c>FileReadTool.ReadImage</c> 产出的
    /// `[text("Read image: 路径 (尺寸, 格式)"), image]` 里那行文本仍在，模型照旧知道读了哪张图。
    /// </summary>
    public static string? ResolveSupportedImageMediaType(string? imageBase64, string? declaredMediaType)
    {
        // 没有字节就没有「图」可言。声称 png 也不算 —— 这种块送出去只会换来一次 400。
        if (string.IsNullOrWhiteSpace(imageBase64))
        {
            return null;
        }

        var detected = DetectImageMediaTypeFromBase64(imageBase64);
        if (detected is not null)
        {
            return SupportedImageMediaTypes.Contains(detected) ? detected : null;
        }

        // S-264：**嗅探认不出 ⇒ 不再信任声明。**
        //
        // 修前这里回落到 declared，理由是「怕嗅探漏掉不认识的合法格式」。但那恰恰是脏图的通道：
        // 损坏 / 半截写入 / 非图像内容 / 未列的新格式，全部返回 null，于是全部被贴上声明的
        // `image/png` 送上上游，换回 400 `unsupported image`。真实现场（10-27～10-28）18 条
        // 图像 400 里 **10 条在微信渠道会话**，根本不经过 FileReadTool —— 只改工具层治不住。
        //
        // 收严不误杀白名单格式：`DetectImageMediaTypeFromBase64` 认 png/jpeg/webp/gif 全部四种
        // （外加 bmp/tiff/ico/svg），覆盖面**不小于**白名单。所以「声明是白名单格式、嗅探却
        // 认不出」只可能是「字节根本不是那四种」—— 它就是脏图，丢它是对的。
        var declared = NormalizeDeclaredMediaType(declaredMediaType);
        WorkerLog.Warn(
            $"image block dropped before provider turn: unrecognizable image bytes " +
            $"(declared={declared ?? "(none)"}); the block stays in history but no longer reaches the wire");
        return null;
    }

    /// <summary>
    /// url 形态 image 块的出门判据（S-261）：上游**自己拿得到这张图**才返回 url，否则 null。
    ///
    /// 为什么需要这一道 —— S-246 的白名单闸只覆盖 base64 形态。`source.type == "url"` 在
    /// <c>OpenAIChatRequestBuilder</c> 与 <c>AnthropicMessagesInputWriter</c> 里都是直接透传：
    /// 同一个语义（「这张图能不能出门」）长了两份判据，base64 那半有闸、url 那半零闸。
    /// 而历史消息从 DB 重放时，url 形态的块会原样进请求。
    /// 一张 <c>file:///</c> / <c>oc-media://</c> 的图送到上游必然换回 400 `unsupported image`，
    /// 块又留在历史里每轮重发 ⇒ 整个会话在清空历史前不可用。
    ///
    /// 判据只看三点，不需要猜渠道：http(s) 放行（上游可拉）；`data:…;base64,` 交回
    /// <see cref="ResolveSupportedImageMediaType"/>（嗅探优先 + 白名单），与 base64 块**同源判据**；
    /// 其余 scheme 上游一律解析不了，丢。
    /// </summary>
    /// <param name="imageSource">image 块的 <c>source</c> 对象。</param>
    /// <param name="warn">丢弃时是否写日志。<c>HasUsableImageBlock</c> 这类探测调用传 false，避免重复告警。</param>
    public static string? SendableImageUrl(JsonElement imageSource, bool warn = true)
    {
        if (imageSource.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        var url = JsonHelpers.GetString(imageSource, "url")?.Trim();
        if (string.IsNullOrEmpty(url))
        {
            return null;
        }

        if (url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return url;
        }

        // `data:image/png;base64,AAAA…` —— 字节就在 url 里，按 base64 那套判。
        const string base64Marker = ";base64,";
        var marker = url.StartsWith("data:", StringComparison.OrdinalIgnoreCase)
            ? url.IndexOf(base64Marker, StringComparison.OrdinalIgnoreCase)
            : -1;
        if (marker > 5)
        {
            var declared = url[5..marker];
            var base64 = url[(marker + base64Marker.Length)..];
            if (ResolveSupportedImageMediaType(base64, declared) is not null)
            {
                return url;
            }
        }

        if (warn)
        {
            // 只回显 scheme：data: 的载荷可能很长，日志里不能带。
            var colon = url.IndexOf(':');
            var scheme = colon > 0 && colon <= 12 ? url[..(colon + 1)] : "(none)";
            WorkerLog.Warn(
                $"image block dropped before provider turn: unsendable image url " +
                $"(scheme={scheme}); the block stays in history but no longer reaches the wire");
        }

        return null;
    }

    // ── Tool result helpers ──

    /// <summary>
    /// 这段 tool result content 里有没有**真能出门**的图像块（S-246）。
    ///
    /// 判据必须与组包闸门同源：只看 `data` 非空是不够的 —— 一张被闸门丢掉的脏图
    /// 会让调用方误以为「有图」而走 parts 分支，写出一个只有 text 的 parts 数组；
    /// 上游对空 parts 同样报错，等于把 400 从「图不合法」换成「内容不合法」。
    /// </summary>
    public static bool HasUsableImageBlock(JsonElement content)
    {
        if (content.ValueKind != JsonValueKind.Array)
        {
            return false;
        }

        foreach (var block in content.EnumerateArray())
        {
            if (IsSendableImageBlock(block, warn: false))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// 单个 content block 是不是**放得出去**的图像块（S-264）。
    ///
    /// 这是「这张图能不能出门」的唯一判据，三条协议、三个位置共用：
    /// 探测要不要走多模态分支、组包时丢不丢这个块、tool result 里算不算「有图」。
    /// S-261 曾把 url 闸补进 chat 与 Anthropic 两条协议，却漏了 Responses 的用户消息路径 ——
    /// 那条路自己写了一份「url 非空」的旧判据，于是 `file:///` 图照样出门换回 400。
    /// 判据搬到这里以后，再不会有哪个调用点漏掉。
    /// </summary>
    /// <param name="block">content 数组里的单个块。</param>
    /// <param name="warn">url 被丢弃时是否写日志；探测调用传 false，避免同一张图重复告警。</param>
    public static bool IsSendableImageBlock(JsonElement block, bool warn = false)
    {
        if (JsonHelpers.GetString(block, "type") != "image")
        {
            return false;
        }
        if (!block.TryGetProperty("source", out var source) || source.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        if (JsonHelpers.GetString(source, "type") == "url")
        {
            // url 非空不等于「能出门」：file:/// 、oc-media:// 上游一律解析不了。
            return SendableImageUrl(source, warn) is not null;
        }

        var data = JsonHelpers.GetString(source, "data");
        if (string.IsNullOrWhiteSpace(data))
        {
            return false;
        }

        var declared = JsonHelpers.GetString(source, "mediaType");
        var mediaType = ResolveSupportedImageMediaType(data, declared);
        if (mediaType is null)
        {
            return false;
        }

        // S-264：格式对但字节没写完（下载到一半的截图、被中断的保存）一样出不了门 ——
        // 上游回 400 `invalid image`，坏块留在历史里每轮重发。判据与 Read 工具同源
        // （ImageFileProbe.JudgeContainer），只是入口从 path 换成 base64。
        if (!ImageFileProbe.HasCompleteContainerInBase64(data, mediaType))
        {
            if (warn)
            {
                WorkerLog.Warn(
                    $"image block dropped before provider turn: container incomplete " +
                    $"(media={mediaType}, base64Chars={data.Length})");
            }
            return false;
        }

        return true;
    }

    /// <summary>
    /// 单块「解析成可发送的 <c>data:</c> URL」的唯一入口（T-045）。
    ///
    /// ## 为什么要有这一条
    ///
    /// 组包时同一张图要问三次「它能不能出门」：`HasUsableImageBlock` 判工具结果要不要
    /// 走 parts 分支、`WriteToolImageParts` 决定这一块写不写、`BuildBase64ImageUrl`
    /// 拼 URL。三处各自 `GetString(source, "data")`，一张 1.2 MB 的截图就是三份
    /// 一模一样的 string —— 加起来 3.6 MB，**每张图每轮**。
    ///
    /// 合并成一次：取一次 data、验一次、拼一次。返回 <c>null</c> 就代表这块该丢，
    /// 调用方不需要再自己判一遍。
    ///
    /// <summary>
    /// 可出门图像块的最小载体（T-045）：判据通过后只留这两样，URL 由写入侧按需拼。
    /// </summary>
    public readonly record struct SendableImage(string Data, string MediaType);

    /// <summary>
    /// base64 图像块的出门判据，**返回载荷而不是拼好的 URL**（T-045）。
    ///
    /// ## 为什么不再返回 `string`
    ///
    /// 组包终点的 `Utf8JsonWriter` 收 UTF-8 字节。旧做法先把
    /// <c>"data:" + mediaType + ";base64," + data</c> 拼成一份 UTF-16 字符串
    /// （一张截图 ≈ 1.2 MB），写入时 writer 再把它**整串转码**成 UTF-8 ——
    /// 判据 1 份 + 拼 URL 1 份 + 转码 1 份，每张图 3 份大字符串，其中两份纯属浪费：
    /// 前缀与 base64 都是纯 ASCII，UTF-8 下逐字节就是 UTF-16 的低半字节。
    ///
    /// 现在判据只留下 <see cref="SendableImage"/>，写入侧用
    /// <see cref="WriteDataUrlUtf8"/> 直接在字节层拼，每张图只剩
    /// 「取 data（1 份）+ 写入缓冲（1 份）」，中间的 UTF-16 URL 与转码副本全部消失。
    ///
    /// 判据顺序与 <see cref="IsSendableImageBlock"/> 完全一致（url 分支 → data 非空
    /// → 媒体类型白名单 → 容器完整性），只是把结果直接给出来，不再让调用方重复取数。
    /// </summary>
    /// <param name="block">content 数组里的单个块。</param>
    /// <param name="warn">被丢弃时是否写日志。探测调用传 false，避免同一张图重复告警。</param>
    /// <returns>判据通过时给出载荷与媒体类型；不可发送时返回 <c>null</c>。</returns>
    public static SendableImage? BuildSendableImage(JsonElement block, bool warn = false)
    {
        if (JsonHelpers.GetString(block, "type") != "image")
        {
            return null;
        }
        if (!block.TryGetProperty("source", out var source) || source.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        if (JsonHelpers.GetString(source, "type") == "url")
        {
            // url 形态走原路径：上游自己拉取，载荷小，不值得做字节层优化
            var url = SendableImageUrl(source, warn);
            return url is null ? null : new SendableImage(url, "url");
        }

        var data = JsonHelpers.GetString(source, "data");
        if (string.IsNullOrWhiteSpace(data))
        {
            return null;
        }

        var declared = JsonHelpers.GetString(source, "mediaType");
        var mediaType = ResolveSupportedImageMediaType(data, declared);
        if (mediaType is null)
        {
            if (warn)
            {
                WorkerLog.Warn(
                    $"image block dropped before provider turn: unsupported media type " +
                    $"(declared={declared ?? "?"}, detected={DetectImageMediaTypeFromBase64(data) ?? "unknown"})");
            }
            return null;
        }

        if (!ImageFileProbe.HasCompleteContainerInBase64(data, mediaType))
        {
            if (warn)
            {
                WorkerLog.Warn(
                    $"image block dropped before provider turn: container incomplete " +
                    $"(media={mediaType}, base64Chars={data.Length})");
            }
            return null;
        }

        // StripDataUrlPrefix：已是纯 base64 时返回原引用，不复制
        return new SendableImage(StripDataUrlPrefix(data), mediaType);
    }

    /// <summary>
    /// 把 <see cref="SendableImage"/> 以 <c>data:</c> URL 形态写成**一个 JSON 字符串值** ——
    /// 全程 UTF-8 字节层（T-045）。外层 <c>{"type":"image_url","image_url":{...}}</c>
    /// 的结构由调用方负责写，这里只写 <c>url</c> 的值。
    ///
    /// 前缀（<c>data:</c> / <c>;base64,</c>）与 base64 载荷都是纯 ASCII，所以
    /// 「UTF-16 string → UTF-8」的转码可以退化为「char → byte」的逐字节截取，
    /// 手写循环而不是走 <see cref="System.Text.Encoding.UTF8"/>：后者会先量一遍
    /// 长度再分配中间缓冲，一张 1.2 MB 的图中间又是两份。
    ///
    /// 前缀 + 媒体类型最长 30 字节左右，栈上放得下（stackalloc 512 是给未来
    /// 扩展留的余量）。
    /// </summary>
    public static void WriteDataUrlUtf8(Utf8JsonWriter writer, in SendableImage image)
    {
        var data = image.Data;

        // 前缀最长 "data:image/svg+xml;base64," = 25 字节，128 足够
        Span<byte> prefix = stackalloc byte[128];
        var prefixLen = 0;
        foreach (var c in "data:")
        {
            prefix[prefixLen++] = (byte)c;
        }
        foreach (var c in image.MediaType)
        {
            prefix[prefixLen++] = (byte)c;
        }
        foreach (var c in ";base64,")
        {
            prefix[prefixLen++] = (byte)c;
        }

        var total = prefixLen + data.Length;
        byte[]? rented = total > 4096 ? ArrayPool<byte>.Shared.Rent(total) : null;
        try
        {
            Span<byte> buffer = rented is not null ? rented.AsSpan(0, total) : stackalloc byte[total];
            // 只能拷 prefixLen 个字节：prefix 是 128 字节的 stackalloc，整块 CopyTo 到
            // 只有 total 字节的目标上，会在小图（base64+前缀 < 128 字节）抛
            // ArgumentException: Destination is too short。
            prefix[..prefixLen].CopyTo(buffer);
            for (var i = 0; i < data.Length; i++)
            {
                buffer[prefixLen + i] = (byte)data[i];
            }
            writer.WriteStringValue(buffer);
        }
        finally
        {
            if (rented is not null)
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }
    }

    /// <summary>
    /// 把一段 content 数组里**所有能出门**的图像块一次判完（T-045）。
    ///
    /// 组包时的典型流程是「先判有没有图（决定走 parts 还是纯文本），再逐块写」。
    /// 如果两步各自调用判据，同一张图每轮就验两遍、取两遍 data。合并成
    /// 「先判完，再按结果走分支 + 复用同一份」之后：
    ///
    /// - 每张图只 `GetString(source,"data")` 一次；
    /// - 容器完整性只判一次；
    /// - 返回的列表直接喂给写入侧，写入时才在字节层拼 URL。
    ///
    /// 返回空列表就代表「这段 content 没有可发送的图」，调用方据此走纯文本分支，
    /// 不会写出空 parts 数组（上游对空 parts 报 400）。
    /// </summary>
    /// <param name="content">tool result 或消息的 content 数组。</param>
    /// <param name="warn">被丢弃时是否写日志。探测调用传 false，避免同一张图重复告警。</param>
    public static List<SendableImage> BuildSendableImages(JsonElement content, bool warn = false)
    {
        var images = new List<SendableImage>();
        if (content.ValueKind != JsonValueKind.Array)
        {
            return images;
        }

        foreach (var block in content.EnumerateArray())
        {
            var image = BuildSendableImage(block, warn);
            if (image is not null)
            {
                images.Add(image.Value);
            }
        }

        return images;
    }

    /// <summary>
    /// <see cref="BuildSendableImages(JsonElement, bool)"/> 的列表版本 ——
    /// 消息的 <c>ContentBlocks</c> 已经是 <see cref="IReadOnlyList{JsonElement}"/>，
    /// 不必再包一层 <c>JsonElement</c> 数组。
    /// </summary>
    public static List<SendableImage> BuildSendableImages(IReadOnlyList<JsonElement> content, bool warn = false)
    {
        var images = new List<SendableImage>();
        for (var i = 0; i < content.Count; i++)
        {
            var image = BuildSendableImage(content[i], warn);
            if (image is not null)
            {
                images.Add(image.Value);
            }
        }

        return images;
    }

    public static string ToolResultToString(JsonElement content)
    {
        if (content.ValueKind == JsonValueKind.String)
        {
            return content.GetString() ?? string.Empty;
        }

        if (content.ValueKind != JsonValueKind.Array)
        {
            return content.GetRawText();
        }

        var text = new StringBuilder();
        foreach (var block in content.EnumerateArray())
        {
            if (JsonHelpers.GetString(block, "type") == "text" &&
                JsonHelpers.GetString(block, "text") is { Length: > 0 } blockText)
            {
                if (text.Length > 0)
                {
                    text.Append('\n');
                }
                text.Append(blockText);
            }
        }
        return text.ToString();
    }
}

