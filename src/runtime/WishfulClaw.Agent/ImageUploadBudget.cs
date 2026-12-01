namespace WishfulClaw.Agent;

/// <summary>
/// 单次请求的图像发送预算（T-537 刀 2）。
///
/// ## 为什么组包侧还要再拦一道
///
/// 壳侧阶梯（`src/tauri/src/desktop/capture/upload.rs`）只保证**新截的图**进预算，
/// 管不了三件事：历史消息里早先存的 base64、`ReadImage` 读进来的本地大图、
/// 以及一轮里连截好几张。任何一条漏过去，上游就是 400/422，而 run 当场断在「发图」这一步。
///
/// 所以出口处再收一次口：单图超预算 → 这张不发；合计超预算 → 后续的不发。
/// 两条都必须带一句「图没发，去看落盘文件」，否则模型会以为自己看见了画面。
///
/// ## 为什么按写入顺序丢（而不是先丢最旧的）
///
/// 「先丢最旧」要先把整轮所有图量一遍，等于每张图多一次 base64 解码/拷贝 ——
/// 而实际上历史图在渲染层就被占位化（S-275/S-284）了，请求里带 base64 的基本只有当前轮。
/// 用一个确定、单趟、零额外分配的规则，比省一张图更重要。
/// </summary>
internal sealed class ImageUploadBudget
{
    /// <summary>单图 base64 上限，与壳侧阶梯的 `MAX_UPLOAD_BASE64_BYTES` 对齐。</summary>
    public const int MaxImageBase64Chars = 1_000_000;

    /// <summary>单请求图片合计上限。约等于 2.25 MB 原始字节。</summary>
    public const long MaxRequestBase64Chars = 3_000_000;

    private long _used;

    /// <summary>当前已占用的 base64 字符数。</summary>
    public long Used => _used;

    /// <summary>这张图还能不能发；不能发时 <paramref name="reason"/> 说明撞了哪条线。</summary>
    public bool TryAdmit(int base64Chars, out string reason)
    {
        if (base64Chars > MaxImageBase64Chars)
        {
            reason =
                $"single image is {base64Chars:N0} base64 chars, over the per-image budget of {MaxImageBase64Chars:N0}";
            return false;
        }

        if (_used + base64Chars > MaxRequestBase64Chars)
        {
            reason =
                $"request already carries {_used:N0} base64 chars of images; adding {base64Chars:N0} " +
                $"would exceed the per-request budget of {MaxRequestBase64Chars:N0}";
            return false;
        }

        _used += base64Chars;
        reason = string.Empty;
        return true;
    }
}
