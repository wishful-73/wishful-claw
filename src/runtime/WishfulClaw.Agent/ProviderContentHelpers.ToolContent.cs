// 工具结果整形与「可发送图像」载体（T-045）。从 ProviderContentHelpers.cs 拆出来的。
//
// 拆的理由：本文件管的是**工具结果里的图片怎么出门** —— SendableImage 是判据通过后留下的
// 最小载体，BuildSendableImage / BuildSendableImages 一次性取 data、验一遍、交给
// WriteDataUrlUtf8 在字节层拼，ToolResultToString 负责纯文本那半。这些全都是「整形 + 写出」。
// 主文件留的是「判据本身」（媒体类型识别、IsSendableImageBlock / SendableImageUrl），
// 两者常改的节奏不同：判据跟着上游 400 走，整形跟着内存 profile 走。
//
// 两个文件都是 partial，调用方零改动。
using System.Buffers;
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

public static partial class ProviderContentHelpers
{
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
    /// 组包时同一张图要问两次「它能不能出门」：`BuildSendableImages` 判定这一块能不能发、
    /// `WriteToolImageCarrierMessage` 拼 URL（T-536 之后 tool 消息的 content 恒为字符串，
    /// tool 结果里的图统一改由紧随其后的 user 消息带走）。两处各自 `GetString(source, "data")`，
    /// 一张 1.2 MB 的截图就是两份
    /// 一模一样的 string —— 加起来 3.6 MB，**每张图每轮**。
    ///
    /// 合并成一次：取一次 data、验一次、拼一次。返回 <c>null</c> 就代表这块该丢，
    /// 调用方不需要再自己判一遍。
    ///
    /// <summary>
    /// 可出门图像块的最小载体（T-045）：判据通过后只留这几样，URL 由写入侧按需拼。
    ///
    /// `FilePath`（T-596）：这张图在盘上的位置，**只有真落过盘才有值**。
    /// 它的唯一用途是超预算被拦下时能告诉模型「图在哪、去 Read」。
    /// 聊天窗的图发送前已经落盘（`image-persist-chat.ts`）⇒ 这一段本来就有值，
    /// 之前没带下去，于是提示里只能写一句没有路径的「请 Read 落盘文件」—— 模型无路可走。
    /// </summary>
    public readonly record struct SendableImage(string Data, string MediaType, string? FilePath = null);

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
            return url is null ? null : new SendableImage(url, "url", JsonHelpers.GetString(source, "filePath"));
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
        return new SendableImage(
            StripDataUrlPrefix(data),
            mediaType,
            JsonHelpers.GetString(source, "filePath"));
    }

    /// <summary>
    /// 用户消息里一张图被预算拦下时，替它写的那行字（T-596）。
    ///
    /// ## 为什么抽成函数
    ///
    /// 旧文案写「需要时请 Read 对应落盘文件」，但**没给路径**，模型无处可 Read；
    /// 而没落盘时这句话又是纯假话。两条分支必须分开写，且必须能被断言抓住 ——
    /// 文案写在 `Utf8JsonWriter` 调用里就只能靠人看。
    /// </summary>
    /// <param name="reason">预算判据给出的原因（撞了哪条线）。</param>
    /// <param name="filePath">盘上路径；<c>null</c> / 空白表示这张图没落盘。</param>
    public static string DescribeSkippedMessageImage(string reason, string? filePath)
    {
        var hint = string.IsNullOrWhiteSpace(filePath)
            ? "这张图没有落盘，你也无法 Read 它 —— 需要看图请让用户重发（可以拆小 / 压缩），或改用文字描述。"
            : $"原图已落盘：{filePath}（可 Read 回看）。";
        return $"[image omitted] 这张图片超出本轮图片发送预算，未随请求发出（{reason}）；{hint}";
    }

    /// <summary>
    /// 工具结果里的图被预算拦下时的抬头句（T-596）：有路径就一并列出，没有就说没有。
    /// </summary>
    public static string DescribeSkippedToolImages(
        int sent,
        int skipped,
        IReadOnlyList<string> skippedPaths)
    {
        if (skipped <= 0)
        {
            return $"[tool result images] 上一步工具结果里的 {sent} 张图片随本条消息送达。";
        }

        var tail = skippedPaths.Count > 0
            ? $"（已落盘，可 Read 回看：{string.Join("、", skippedPaths)}）。"
            : "（未落盘，Read 不到；需要内容请让用户重发或改用文字描述）。";
        return $"[tool result images] 上一步工具结果里的 {sent} 张图片随本条消息送达；" +
               $"另有 {skipped} 张超出本轮图片发送预算未发送{tail}";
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
