// T-144（旧实现 S-313a）回归：新建项目必须落一套开发工作流规范与模板。
// T-706 起布局变更：AGENTS.md / dev-workflow.md 在 <项目>/<ProjectDirName>/ 顶层，
// workflow/ 只放记录类与 templates/；模板里的 {{PROJECT_DIR}} 写入时替换成实际目录名。
//
// 病根：本仓完全没有 `WorkflowTemplateWriter`，也没有那四个模板资源，更没在
// `DbProjectTools.CreateEntity` 里挂 `Ensure`。旧实现 `ae7c9b8a` 已经把这件事做完了，
// 这条是把四块整体搬过来之后的守门测试。
//
// 四块缺一不可，所以这里分开钉：
//   ① 资源真的嵌进程序集了（LogicalName 与 Writer 反查规则对得上）
//   ② 落盘路径是 `<项目>/<ProjectDirName>/…`（AGENTS.md、dev-workflow.md 顶层；templates 在 workflow/templates），
//      模板占位符已替换、dev 环境不许写死 `.wishful-claw`
//   ③ 幂等 —— 用户改过的文件第二次不能被冲回模板原文（最易漏的一条）
//   ④ 不阻塞 —— workingFolder 为空时安静返回空列表，不抛

using System.Text;
using System.Text.Json;
using WishfulClaw.Infrastructure.Storage;
using WishfulClaw.Infrastructure.Workflow;
using WishfulClaw.Persona;

var failures = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok)
    {
        Console.WriteLine($"  ok   {name}");
    }
    else
    {
        failures++;
        Console.WriteLine($"  FAIL {name}{(detail is null ? "" : $"  <- {detail}")}");
    }
}

// ── ① 资源嵌入 ──────────────────────────────────────────────────────────────

Console.WriteLine("== ① 模板资源已嵌入程序集 ==");

var expectedResources = new[]
{
    "Workflow.AGENTS.md",
    "Workflow.dev-workflow.md",
    "Workflow.plan.md",
    "Workflow.changelog.md",
    "Workflow.requirement.md"
};
var actualResources = typeof(WorkflowTemplateWriter).Assembly.GetManifestResourceNames();

foreach (var name in expectedResources)
{
    // 逻辑名对不上时 Writer.ReadResource 会返回 null 并只记一条 Warn —— 静默失败，
    // 所以必须在这里显式断言，不能靠「跑一次看看有没有文件」。
    Check($"资源存在：{name}", actualResources.Contains(name), string.Join(", ", actualResources));
}

// 正文非空：空资源能通过存在性检查，但落盘后是一份空文件。
foreach (var name in expectedResources)
{
    using var stream = typeof(WorkflowTemplateWriter).Assembly.GetManifestResourceStream(name);
    if (stream is null)
    {
        Check($"资源非空：{name}", false, "流为 null");
        continue;
    }
    using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: false);
    var content = reader.ReadToEnd();
    Check($"资源非空：{name}", content.Trim().Length > 0, $"长度 {content.Length}");
}

// ── ②③④ 落盘行为 ───────────────────────────────────────────────────────────

Console.WriteLine("\n== ②③④ 落盘 / 幂等 / 不阻塞 ==");

var sandboxRoot = Path.Combine(Path.GetTempPath(), $"wf-template-{Guid.NewGuid():N}");

try
{
    Directory.CreateDirectory(sandboxRoot);

    // ② 路径与目录名
    var created = WorkflowTemplateWriter.Ensure(sandboxRoot);
    var projectRoot = Path.Combine(sandboxRoot, WishfulClawDataDir.ProjectDirName);
    var workflowRoot = Path.Combine(projectRoot, "workflow");

    Check("首次调用写下了 5 个文件", created.Count == 5, $"实际 {created.Count}：{string.Join(", ", created)}");

    var expectedFiles = new[]
    {
        Path.Combine(projectRoot, "AGENTS.md"),
        Path.Combine(projectRoot, "dev-workflow.md"),
        Path.Combine(workflowRoot, "templates", "plan.md"),
        Path.Combine(workflowRoot, "templates", "changelog.md"),
        Path.Combine(workflowRoot, "templates", "requirement.md")
    };
    foreach (var path in expectedFiles)
    {
        Check($"落盘存在：{Path.GetRelativePath(sandboxRoot, path)}", File.Exists(path));
    }

    // 目录名必须来自 ProjectDirName，不能写死 —— dev 实例下是 .wishful-claw-dev，
    // 写死会让落盘位置和提示里的指针指向两个不同目录，而两边失败都是静默的。
    var expectedDirName = WishfulClawDataDir.ProjectDirName;
    Check(
        $"目录名取自 ProjectDirName（{expectedDirName}）",
        Directory.Exists(projectRoot) && Directory.Exists(workflowRoot));

    // T-706：模板里的 {{PROJECT_DIR}} 已替换为实际目录名，且不再残留占位符
    var agentsText = File.ReadAllText(Path.Combine(projectRoot, "AGENTS.md"));
    Check("AGENTS.md 已替换占位符", agentsText.Contains($"{expectedDirName}/dev-workflow.md", StringComparison.Ordinal));
    Check("AGENTS.md 不残留占位符", !agentsText.Contains("{{PROJECT_DIR}}", StringComparison.Ordinal));
    Check("AGENTS.md 含开发工作流一节", agentsText.Contains("## 开发工作流", StringComparison.Ordinal));
    Check("AGENTS.md 含热记忆写入时机一节", agentsText.Contains("## 热记忆写入时机", StringComparison.Ordinal));
    Check("AGENTS.md 含项目约定一节", agentsText.Contains("## 项目约定", StringComparison.Ordinal));
    Check("AGENTS.md 不再写死 .wishful-claw", !agentsText.Contains(".wishful-claw", StringComparison.Ordinal));

    var specText = File.ReadAllText(Path.Combine(projectRoot, "dev-workflow.md"));
    Check("dev-workflow.md 已替换占位符", specText.Contains($"{expectedDirName}/", StringComparison.Ordinal));
    Check("dev-workflow.md 不残留占位符", !specText.Contains("{{PROJECT_DIR}}", StringComparison.Ordinal));
    Check("dev-workflow.md 不再写死 .wishful-claw", !specText.Contains(".wishful-claw", StringComparison.Ordinal));

    // ③ 幂等：改过的文件不能被冲掉
    var specPath = Path.Combine(projectRoot, "dev-workflow.md");
    var userEdit = "# 我改过的规范\n\n这条不能被模板冲掉。\n";
    File.WriteAllText(specPath, userEdit, new UTF8Encoding(false));

    var secondRun = WorkflowTemplateWriter.Ensure(sandboxRoot);
    Check("第二次调用不再写任何文件", secondRun.Count == 0, $"实际写了 {secondRun.Count} 个");
    Check(
        "用户改过的文件保持原样",
        File.ReadAllText(specPath) == userEdit,
        File.ReadAllText(specPath).Trim());

    // 只缺一个文件时，只补这一个
    File.Delete(Path.Combine(workflowRoot, "templates", "plan.md"));
    var thirdRun = WorkflowTemplateWriter.Ensure(sandboxRoot);
    Check("只补缺失的那一个", thirdRun.Count == 1, $"实际 {thirdRun.Count}：{string.Join(", ", thirdRun)}");
    Check(
        "补回的是 plan.md",
        thirdRun.Count == 1 && thirdRun[0].EndsWith("plan.md", StringComparison.OrdinalIgnoreCase),
        string.Join(", ", thirdRun));
    Check(
        "已改过的规范仍未被动",
        File.ReadAllText(specPath) == userEdit);

    // ④ 不阻塞：空 / null 路径安静返回
    Check("空字符串入参返回空列表", WorkflowTemplateWriter.Ensure("").Count == 0);
    Check("null 入参返回空列表", WorkflowTemplateWriter.Ensure(null).Count == 0);
    Check("纯空白入参返回空列表", WorkflowTemplateWriter.Ensure("   ").Count == 0);

    // UTF-8 无 BOM：带 BOM 的 md 在部分编辑器里首行会被吃掉
    var freshBytes = File.ReadAllBytes(Path.Combine(workflowRoot, "templates", "plan.md"));
    Check(
        "落盘为 UTF-8 无 BOM",
        !(freshBytes.Length >= 3 && freshBytes[0] == 0xEF && freshBytes[1] == 0xBB && freshBytes[2] == 0xBF));

    // ── ⑤ 提示词指针（T-706 刀2）────────────────────────────────────────────

    Console.WriteLine("\n== ⑤ 提示词指针 ==");

    var dirName = WishfulClawDataDir.ProjectDirName;
    var promptParams = JsonDocument.Parse("{\"workingFolder\":" + JsonSerializer.Serialize(sandboxRoot) + "}").RootElement;
    string BuildPrompt() => PromptBuilder.Build(
        PromptProfile.Main,
        null,
        promptParams,
        personaId: null,
        workingFolder: sandboxRoot,
        language: "zh",
        userRules: null);

    // 写入后：两份文件都在 → 两条指针都要在，且指向新路径（不再带 workflow/ 一层）
    var promptWithFiles = BuildPrompt();
    Check(
        "AGENTS.md 指针已注入",
        promptWithFiles.Contains($"{dirName}/AGENTS.md", StringComparison.Ordinal),
        "提示词里找不到 AGENTS.md 指针");
    Check(
        "dev-workflow 指针指向顶层",
        promptWithFiles.Contains($"{dirName}/dev-workflow.md", StringComparison.Ordinal),
        "提示词里找不到顶层 dev-workflow.md 指针");
    Check(
        "旧路径 workflow/dev-workflow.md 不再出现",
        !promptWithFiles.Contains($"{dirName}/workflow/dev-workflow.md", StringComparison.Ordinal));

    // 删掉 AGENTS.md 与 dev-workflow.md → 两条指针都要消失（不给假指针）
    File.Delete(Path.Combine(projectRoot, "AGENTS.md"));
    File.Delete(Path.Combine(projectRoot, "dev-workflow.md"));
    var promptWithoutFiles = BuildPrompt();
    Check(
        "删掉 AGENTS.md 后指针消失",
        !promptWithoutFiles.Contains($"{dirName}/AGENTS.md", StringComparison.Ordinal));
    Check(
        "删掉 dev-workflow.md 后指针消失",
        !promptWithoutFiles.Contains($"{dirName}/dev-workflow.md", StringComparison.Ordinal));
}
finally
{
    try { Directory.Delete(sandboxRoot, recursive: true); } catch { /* 清理失败不影响结论 */ }
}

Console.WriteLine(failures == 0 ? "\nT-144 / T-706 全部通过" : $"\nT-144 / T-706 失败 {failures} 项");
return failures == 0 ? 0 : 1;
