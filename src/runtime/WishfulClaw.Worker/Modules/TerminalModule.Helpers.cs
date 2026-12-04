using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.Worker.Modules;

/// <summary>
/// `terminal/*` handler 共用的小工具（`TerminalModule` 的 partial 部分）。
/// </summary>
/// <remarks>
/// <para>
/// 从 `TerminalModule.cs` 拆出来（2026-12-04，500 行门禁）：这里全是「回执形状对齐」
/// 与「参数提取」，与命令分派无关。拆之前那个文件 507 行、其中一半是这种一次性小函数；
/// 往里继续加东西的人（比如给 not found 加取证）每次都要先挤掉别人才放得下。
/// </para>
/// <para>
/// 边界就是「有没有副作用」：这几个函数都不碰 pty、不读账本，纯拼装/读参数。
/// </para>
/// </remarks>
internal sealed partial class TerminalModule
{
    /// <summary>
    /// TS 侧这几个 handler 失败时回的是 `{ error }`，成功回的是 `{ success: true }`。
    /// 这里用 <see cref="SimpleSuccessResult"/> 对齐：形状同为 `{success, error}`，
    /// 只是失败时会多一个 `success:false`（TS 不写）—— 消费方只查 `error` 在不在，多一个布尔无害。
    /// </summary>
    private static WorkerResponse Ok()
        => WorkerResponse.Json(new SimpleSuccessResult(true), WishfulClawJsonContext.Default.SimpleSuccessResult);

    private static WorkerResponse Fail(string error)
        => WorkerResponse.Json(new SimpleSuccessResult(false, error), WishfulClawJsonContext.Default.SimpleSuccessResult);

    private static TerminalSessionRecord ToRecord(PtySession session) => Manager.ToRecord(session);

    /// <summary>把一段会话记录接上 buffer 文本（取不到就原样返回，不带这个字段）。</summary>
    private static TerminalSessionRecord WithBuffer(string id, TerminalSessionRecord record)
    {
        var buffer = Manager.SnapshotText(id);
        return buffer is null ? record : record with { Buffer = buffer };
    }

    private static string? GetString(JsonElement element, string name)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString();
        }

        return null;
    }

    private static int GetInt(JsonElement element, string name, int defaultValue)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.Number &&
            prop.TryGetInt32(out var value))
        {
            return value;
        }

        return defaultValue;
    }
}
