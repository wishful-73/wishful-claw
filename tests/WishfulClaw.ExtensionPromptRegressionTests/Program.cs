// T-367 回归：扩展往 systemPrompt 里 append 的片段，必须真进得了提示词。
//
// 病根不在采集侧（`ctx.provide('systemPrompt', { append })` 一直把片段写进 state.sections），
// 而在出口 —— 全仓没有第二个读取点，于是「插件说它能改 agent 行为、装了也确实执行了 append，
// 但片段永远进不了请求」。既不报错也没产物，比报错难查得多。
//
// 这里钉四件事：
//   ① 有片段 ⇒ 提示词里出现 <extension_prompt> 且含原文
//   ② 没片段 ⇒ 连标签都不出现（不能留空标签白占 token）
//   ③ 顺序：扩展片段在 <user_rules> 之后 —— 它只能追加，不得越权覆盖用户规则与 persona
//   ④ cacheKey：片段变了必须变（否则装/卸/改插件后仍命中旧提示词，
//      症状就是「装了要重启才生效」，正是本单要消灭的事），片段没变必须稳定
//
// 数据目录用临时目录，绝不碰真实库（T-051 口径）。

using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Persona;

var failures = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) Console.WriteLine($"  ok   {name}");
    else
    {
        failures++;
        Console.WriteLine($"  FAIL {name}{(detail is null ? "" : $"  <- {detail}")}");
    }
}

var sandboxRoot = Path.Combine(Path.GetTempPath(), $"t367-{Guid.NewGuid():N}");
Environment.SetEnvironmentVariable("WISHFULCLAW_DATA_DIR", sandboxRoot);
Environment.SetEnvironmentVariable("WISHFULCLAW_INSTANCE_KIND", "test");

try
{
    using var parameters = JsonDocument.Parse("{}");
    const string Sections = "PROBE：这个插件要求你先读 docs/ 再动手。";

    string Build(string? sections) => PromptBuilder.Build(
        PromptProfile.Main,
        null,
        parameters.RootElement,
        personaId: null,
        workingFolder: null,
        language: "zh-CN",
        userRules: "用户规则：简短回答。",
        sandboxEnabled: false,
        extensionPromptSections: sections);

    // ── ① 有片段就进提示词 ──
    var withSections = Build(Sections);
    Check("有片段 ⇒ 出现 <extension_prompt>", withSections.Contains("<extension_prompt>", StringComparison.Ordinal));
    Check("有片段 ⇒ 原文在里面", withSections.Contains(Sections, StringComparison.Ordinal));

    // ── ② 没片段就一个字都不提 ──
    Check("null ⇒ 不出现 <extension_prompt>", !Build(null).Contains("<extension_prompt>", StringComparison.Ordinal));
    Check("空串 ⇒ 不出现 <extension_prompt>", !Build("   ").Contains("<extension_prompt>", StringComparison.Ordinal));

    // ── ③ 只能追加，不能插到用户规则前面 ──
    var userRulesAt = withSections.IndexOf("<user_rules>", StringComparison.Ordinal);
    var extensionAt = withSections.IndexOf("<extension_prompt>", StringComparison.Ordinal);
    Check(
        "扩展片段排在 <user_rules> 之后",
        userRulesAt >= 0 && extensionAt > userRulesAt,
        $"user_rules@{userRulesAt} extension@{extensionAt}");
    Check("不重复出现（一段片段一个块）", withSections.Split("<extension_prompt>").Length == 2);

    // ── ④ cacheKey 跟着片段走 ──
    string Key(string? sections) => SystemPromptCache.ComputeKey(
        "persona-1", null, "zh-CN", "用户规则：简短回答。", null, null, null, null, null, false, false, sections);

    Check("片段不同 ⇒ cacheKey 不同", Key(Sections) != Key("PROBE：另一段内容。"));
    Check("片段相同 ⇒ cacheKey 稳定", Key(Sections) == Key(Sections));
    Check("null 与空串 ⇒ 同键（产出本就一样，不必多存一份）", Key(null) == Key(""));
    Check("有片段 与 没片段 ⇒ 不同键", Key(Sections) != Key(null));

    Console.WriteLine(failures == 0
        ? "\nextension prompt regression checks passed"
        : $"\nextension prompt regression checks FAILED: {failures}");
    return failures == 0 ? 0 : 1;
}
finally
{
    try
    {
        if (Directory.Exists(sandboxRoot)) Directory.Delete(sandboxRoot, recursive: true);
    }
    catch (IOException) { }
    catch (UnauthorizedAccessException) { }
}
