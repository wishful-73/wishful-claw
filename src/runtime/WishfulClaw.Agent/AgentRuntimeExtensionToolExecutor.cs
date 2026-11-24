using System.Buffers;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// T-481：插件安装的执行端 —— `ExtensionInstall` 发一条反向请求就完事。
///
/// 真正的活在 sidecar（`extension-js/install-sync`）：装 → 启用 → 重载，等到底才回执。
/// worker 看不见渲染层，也碰不到 sidecar 的安装流水线，所以只能走反向请求
/// （与 `extension:list-js-tools` 同一条路，映射写在 `src/tauri/src/reverse.rs`）。
///
/// **这条路会慢**：npm 装一个带依赖的插件要几十秒到几分钟，工具默认上限 600 秒
/// （`ToolCallTimeout.DefaultLimitSeconds`）够用。安装进度仍会广播到界面，用户看得见。
/// </summary>
public static class AgentRuntimeExtensionToolExecutor
{
    /// <summary>唯一的工具名。多一个工具就多一份工具表噪音 —— 先只开安装这一件。</summary>
    public const string InstallToolName = "ExtensionInstall";

    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static bool IsExtensionTool(string toolName) =>
        string.Equals(toolName, InstallToolName, StringComparison.Ordinal);

    /// <summary>安装 = 往宿主里塞可执行 JS，与 Write / Edit 同档，走默认模式的审批。</summary>
    public static bool RequiresApproval(string toolName) => IsExtensionTool(toolName);

    public static async Task<string> ExecuteAsync(
        AgentRuntimeNativeToolCall call, JsonElement parameters,
        IWorkerRequestContext context, CancellationToken cancellationToken)
    {
        if (!IsExtensionTool(call.Name))
            return EncodeError($"Unsupported extension tool: {call.Name}");

        var path = (JsonHelpers.GetString(call.Input, "path")
                    ?? JsonHelpers.GetString(call.Input, "dir")
                    ?? string.Empty).Trim();
        if (path.Length == 0)
            return EncodeError("Missing \"path\": pass the absolute folder of the plugin to install.");

        var enable = JsonHelpers.GetBool(call.Input, "enable", true);
        var payload = CreateJsonObject(w =>
        {
            // 键名跟 sidecar 的 readString(record, 'spec', 'path', …) 对齐 —— 两个入口同一张表。
            w.WriteString("path", path);
            w.WriteString("spec", path);
            w.WriteBoolean("enable", enable);
        });

        try
        {
            var response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "extension:install", payload, cancellationToken);
            var error = JsonHelpers.GetString(response, "error") ?? string.Empty;
            return error.Length > 0
                ? EncodeJsonObject(w =>
                {
                    w.WriteBoolean("success", false);
                    w.WriteString("error", error);
                    w.WriteString("path", path);
                })
                : response.GetRawText();
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return EncodeError($"Extension install failed: {ex.Message}");
        }
    }

    private static JsonElement CreateJsonObject(Action<Utf8JsonWriter> writeProperties)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        { writer.WriteStartObject(); writeProperties(writer); writer.WriteEndObject(); }
        using var doc = JsonDocument.Parse(buffer.WrittenMemory);
        return doc.RootElement.Clone();
    }

    private static string EncodeError(string message) =>
        EncodeJsonObject(w => w.WriteString("error", message));

    private static string EncodeJsonObject(Action<Utf8JsonWriter> writeProperties)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        { writer.WriteStartObject(); writeProperties(writer); writer.WriteEndObject(); }
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }
}
