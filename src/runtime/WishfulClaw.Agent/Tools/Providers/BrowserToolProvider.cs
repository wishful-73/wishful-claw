using WishfulClaw.Agent.Tools;
using System.Text.Json;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent.Tools.Providers;

/// <summary>
/// Registers browser tool definitions.
/// Execution: ToolDispatchRouter → AgentRuntimeBrowserExecutor (reverse-request to renderer).
///
/// Every tool here drives the one shared browser surface, so the split is by what the call changes,
/// not by which category it belongs to: reading is safe in any run, clicking and typing only in a
/// work run. Both halves veto a sub-agent — a delegated run has no user watching the window it is
/// taking over.
/// </summary>
public sealed class BrowserToolProvider : IToolProvider
{
    public string Category => "browser";

    public void RegisterTools(ToolRegistry registry)
    {
        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserNavigate",
            "Navigate the built-in browser to a URL. Actions: goto (default, requires url), back, forward, refresh. Opens the browser panel automatically.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["url"] = BrowserToolSchema.CreateStringProperty("URL to navigate to. Required for goto action."),
                    ["action"] = BrowserToolSchema.CreateStringProperty("goto | back | forward | refresh. Default: goto.")
                }),
            visibleScopes: ToolVisibilityScopes.Everywhere,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserGetContent",
            "Extract page content as Markdown (default) or HTML. Optional CSS selector to target a section.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["selector"] = BrowserToolSchema.CreateStringProperty("CSS selector to scope extraction. Omit for full page."),
                    ["type"] = BrowserToolSchema.CreateStringProperty("markdown (default) or html.")
                }),
            visibleScopes: ToolVisibilityScopes.Everywhere,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserScreenshot",
            "Capture a screenshot of the current browser viewport.",
            BrowserToolSchema.CreateObjectSchema(new Dictionary<string, JsonElement>()),
            visibleScopes: ToolVisibilityScopes.Everywhere,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserSnapshot",
            "List all interactive elements with CSS selectors. Call before BrowserClick/BrowserType.",
            BrowserToolSchema.CreateObjectSchema(new Dictionary<string, JsonElement>()),
            visibleScopes: ToolVisibilityScopes.Everywhere,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserClick",
            "Click an element by CSS selector or text= prefix.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["selector"] = BrowserToolSchema.CreateStringProperty("CSS selector or text=<visible text>.")
                },
                new[] { "selector" }),
            visibleScopes: ToolVisibilityScopes.WorkRunsOnly,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserType",
            "Type text into an input element. Optionally clear first and submit.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["selector"] = BrowserToolSchema.CreateStringProperty("CSS selector of input element."),
                    ["text"] = BrowserToolSchema.CreateStringProperty("Text to type."),
                    ["clear"] = BrowserToolSchema.CreateBooleanProperty("Clear before typing. Default: true.", true),
                    ["submit"] = BrowserToolSchema.CreateBooleanProperty("Press Enter after typing. Default: false.", false)
                },
                new[] { "selector", "text" }),
            visibleScopes: ToolVisibilityScopes.WorkRunsOnly,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserScroll",
            "Scroll the page up or down.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["direction"] = BrowserToolSchema.CreateStringProperty("down (default) or up."),
                    ["amount"] = BrowserToolSchema.CreateNumberProperty("Pixels to scroll. Omit for one viewport height.")
                }),
            visibleScopes: ToolVisibilityScopes.Everywhere,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserEvaluate",
            "Execute JavaScript in the page context. Pass the snippet in the \"code\" parameter. " +
            "Use return to return a value; await is supported.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["code"] = BrowserToolSchema.CreateStringProperty(
                        "JavaScript source to run in the page. Wrap the value you want back in `return`.")
                },
                new[] { "code" }),
            visibleScopes: ToolVisibilityScopes.WorkRunsOnly,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "BrowserSetDevice",
            "Switch the built-in browser between desktop and mobile device modes (pc / iphone / pixel / ipad / custom). The page reloads once after switching.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["device"] = BrowserToolSchema.CreateStringProperty("Target device mode: pc (turn emulation off), iphone, pixel, ipad or custom."),
                    ["width"] = BrowserToolSchema.CreateNumberProperty("Custom viewport width in CSS pixels (320-2560). Only used when device is custom."),
                    ["height"] = BrowserToolSchema.CreateNumberProperty("Custom viewport height in CSS pixels (320-2560). Only used when device is custom.")
                },
                new[] { "device" }),
            visibleScopes: ToolVisibilityScopes.Everywhere,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));

        registry.Register(new ToolDefinitionPlaceholder(
            "WebSearch",
            "Multi-engine aggregated web search. No API key required; auto-detects the query intent, queries the matching engines in parallel, then deduplicates and interleaves the hits. The enabled engine set and intent routing are configured in Settings.",
            BrowserToolSchema.CreateObjectSchema(
                new Dictionary<string, JsonElement>
                {
                    ["query"] = BrowserToolSchema.CreateStringProperty("The search query."),
                    ["intent"] = BrowserToolSchema.CreateStringProperty("Override auto-detected intent: general, tech, academic, finance, social, knowledge."),
                    ["maxResults"] = BrowserToolSchema.CreateNumberProperty("Maximum results after deduplication. Default 10.")
                },
                new[] { "query" }),
            visibleScopes: ToolVisibilityScopes.Everywhere,
            excludedScopes: ToolVisibilityScopes.UnattendedRoles));
    }
}
