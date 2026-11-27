using System.Text.Json;
using WishfulClaw.Persona;

namespace WishfulClaw.GoalRegressionTests;

/// <summary>
/// T-237 —— 提示词里必须「指向」文件工具，不能让 Bash 成为读文件的默认路径。
///
/// 病根不是代码：Read/Glob/Grep/LS 全都是 IsCore、可见范围 everywhere、注册顺序还排第一。
/// 问题是提示词**只教了 Bash 怎么用**，从没把文件工具立成首选：
///   ① &lt;tool_calling&gt; 只列类别名（file: read, write, edit and list files），
///      从不出现 `Read` 这个词；
///   ② Project 段只说工作目录是「Bash 的默认 cwd」，没说它也是文件工具的路径基准 ——
///      模型于是认为用文件工具得自己拼绝对路径，而 Bash 相对路径零风险，理性地选了 Bash。
///
/// 这里钉四件事（都是「有没有说」的正面判据，不测模型行为 —— 那个只能真机观察）：
///   ① 四个文件工具名在 &lt;tool_calling&gt; 里真实出现；
///   ② 逐条对照（cat / Get-Content / grep / Select-String …）与「只在要运行东西时才用 Bash」的边界；
///   ③ Project 段同时说明「Bash 的 cwd」和「文件工具的路径基准」；
///   ④ SSH 会话里那条规则必须被限定为本地路径 —— 文件工具够不到远端，
///      不加限定就成了「让模型去用一个必然失败的工具」，比不写更坏。
/// </summary>
internal static partial class Program
{
    private static void RunReadToolPromptSuite()
    {
        // ── ①② 本地会话：<tool_calling> 段 ──
        var local = PromptBuilder.Build(
            PromptProfile.Main,
            null,
            ParseJson("""{"workingFolder":"C:\\\\t237-project"}"""),
            personaId: null,
            workingFolder: @"C:\t237-project",
            language: "zh",
            userRules: null);

        foreach (var name in new[] { "Read", "Grep", "Glob", "LS" })
        {
            AssertEqual(
                true,
                local.Contains($"`{name}`", StringComparison.Ordinal),
                $"<tool_calling> 必须点名 `{name}` —— 提示词里连工具名都不出现，模型不会自己去 schema 数组里挑");
        }

        // 逐条对照：光说「用最窄的工具」太抽象，得给出具体反例。
        foreach (var hint in new[] { "`Get-Content`", "`grep`", "`Select-String`", "`Get-ChildItem`" })
        {
            AssertEqual(
                true,
                local.Contains(hint, StringComparison.Ordinal),
                $"缺少与 Bash 习惯的逐条对照 {hint}（模型不会把「用最窄工具」翻译成「读文件别用 cat」）");
        }

        AssertEqual(
            true,
            local.Contains("not to read, search or list files", StringComparison.Ordinal),
            "必须写明 Bash 的边界：只在「要运行东西」时用，不是读/搜/列文件");

        // ── ③ Project 段：文件工具的路径基准 ──
        AssertEqual(
            true,
            local.Contains("path base for the file tools", StringComparison.Ordinal),
            "Project 段必须说明工作目录也是文件工具的路径基准（只说 Bash 的 cwd 会把模型推向拼绝对路径）");
        AssertEqual(
            true,
            local.Contains("default cwd for Bash commands", StringComparison.Ordinal),
            "Project 段原有的 Bash cwd 说明不能被改掉");

        // ── ④ SSH 会话：规则保留，但限定为本地 ──
        var remote = PromptBuilder.Build(
            PromptProfile.Main,
            null,
            ParseJson("""{"workingFolder":"/srv/app","sshConnectionId":"ssh-237"}"""),
            personaId: null,
            workingFolder: "/srv/app",
            language: "zh",
            userRules: null);

        AssertEqual(
            true,
            remote.Contains("applies to local paths only", StringComparison.Ordinal),
            "SSH 会话里必须把该规则限定为本地路径 —— 文件工具够不到远端，不加限定就是让模型去撞墙");
        AssertEqual(
            true,
            remote.Contains("only ever touch the LOCAL filesystem", StringComparison.Ordinal),
            "SSH 段原有的「文件工具只作用于本地」说明不能被改掉");

        // 反向：本地会话不该出现那句 SSH 限定（它只在带 sshConnectionId 时渲染）。
        AssertEqual(
            false,
            local.Contains("applies to local paths only", StringComparison.Ordinal),
            "本地会话不该出现 SSH 限定语（同一句话在两个场景语义相反）");
    }
}
