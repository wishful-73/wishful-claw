using System.Text.Json;
using System.Text.Json.Nodes;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// 扩展往 system prompt 里追加的片段 —— T-367。
///
/// ## 为什么不在 sidecar 里自己拼
///
/// system prompt 的唯一组装点是 <c>PromptBuilder.Build</c>，缓存键是
/// <c>SystemPromptCache.ComputeKey</c>。从别处拼进去，缓存键就与内容脱钩，
/// 症状是「装完插件要重启才生效」—— 正好是本单要消灭的事。
/// 所以这里只负责**取**，拼与缓存都留在那一处。
///
/// ## 为什么失败就当没有
///
/// 扩展链路是可选件：壳侧没就绪、反向通道超时、一个插件都没装，都是正常状态。
/// 为了夹一段插件文本把整个 agent 循环拖挂，代价与收益完全不成比例 ——
/// 超时 5 秒、异常吞掉、返回 null，等同「没装任何带提示词的插件」。
/// </summary>
internal static class AgentRuntimeExtensionPrompts
{
    /// <summary>反向通道等多久。插件运行时在 host 侧是内存态，正常情况下远快于此。</summary>
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(5);

    /// <summary>
    /// 取全部已装扩展的 `systemPrompt` 片段，按扩展顺序拼成一段文本。
    /// 没有片段（或链路不可用）时返回 null —— 调用方据此决定要不要注入段落。
    ///
    /// 不带取消令牌：调用方（`AgentLoop`）的取消靠 `state.IsCancellationRequested` 轮询，
    /// 这里传 `CancellationToken.None` 与那一套一致，同时靠 5 秒超时兜住反向通道不回复的情况。
    /// </summary>
    public static async Task<string?> ReadAsync(IWorkerRequestContext context)
    {
        try
        {
            // 清单方法的入参用不上，但通道要一份 JsonElement —— `Clone()` 断开
            // `JsonDocument` 的生命周期，不必为了一个空对象写 `using` 块。
            var emptyParameters = JsonDocument.Parse("{}").RootElement.Clone();
            var response = await AgentRuntimeReverseRequests.RequestAsync(
                context,
                "extension:list-js-tools",
                emptyParameters,
                CancellationToken.None,
                RequestTimeout);

            if (response.ValueKind != JsonValueKind.Object ||
                !response.TryGetProperty("sections", out var sections) ||
                sections.ValueKind != JsonValueKind.Array)
            {
                return null;
            }

            var texts = new List<string>();
            foreach (var section in sections.EnumerateArray())
            {
                var text = JsonHelpers.GetString(section, "text");
                if (!string.IsNullOrWhiteSpace(text)) texts.Add(text.Trim());
            }

            return texts.Count == 0 ? null : string.Join("\n\n", texts);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            WorkerLog.Debug($"extension prompt sections unavailable: {ex.Message}");
            return null;
        }
    }
}
