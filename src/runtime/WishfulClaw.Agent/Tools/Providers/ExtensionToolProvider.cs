using WishfulClaw.Agent.Tools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent.Tools.Providers;

/// <summary>
/// T-481：插件安装的工具定义 —— agent 自己写插件、装给自己用的那一只手。
///
/// 执行：ToolDispatchRouter → AgentRuntimeExtensionToolExecutor → 反向请求 `extension:install`
/// → 壳 `reverse.rs` 映射到 sidecar 的 `extension-js/install-sync`
/// （装 → 启用 → 重载，等到底才回话）。
///
/// 为什么不是「让 agent 调 shell 跑 pnpm」：那条路绕开预检（清单缺失 / id 撞车 / 入口不存在）、
/// 绕开 `extensions.json` 登记（装完也不算启用）、也不会有投影到 profile 根那一步 ——
/// 结果是「文件都在，界面里什么都没有」。安装流水线只该有一个入口。
/// </summary>
public sealed class ExtensionToolProvider : IToolProvider
{
    public string Category => "extension";

    public void RegisterTools(ToolRegistry registry)
    {
        registry.Register(new ToolDefinitionPlaceholder(
            "ExtensionInstall",
            "Install a dsh plugin from a local folder and (by default) enable it immediately. " +
            "Use this after writing a plugin's files to disk: it runs the host's install pipeline " +
            "(manifest pre-check, install, projection, extension.json registration), enables the plugin " +
            "and reloads it so its tools/slots are live without restarting the app. " +
            "Returns the final phase plus what is live (enabled, reloaded, tool names). " +
            "Plugin contract (manifest fields, host/client halves, slots and services): docs/dsh-plugin-api.md.",
            ToolSchemaBuilder.Object(
                new()
                {
                    ["path"] = ToolSchemaBuilder.String(
                        "Absolute path of the plugin folder (must contain package.json). The folder is installed, not moved."),
                    ["enable"] = ToolSchemaBuilder.Boolean(
                        "Enable the plugin after installing. Defaults to true — an installed but disabled plugin is invisible to the agent.")
                },
                ["path"]),
            availableModes: ["normal", "goal"],
            // 与 Write / Edit 同档：这是往宿主里塞可执行 JS，只在有人的工作运行里出现。
            visibleScopes: ToolVisibilityScopes.WorkRunsOnly));
    }
}
