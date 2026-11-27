// T-144（旧实现 S-313a）回归：新建项目必须落一套开发工作流规范与模板。
//
// 病根：本仓完全没有 `WorkflowTemplateWriter`，也没有那四个模板资源，更没在
// `DbProjectTools.CreateEntity` 里挂 `Ensure`。旧实现 `ae7c9b8a` 已经把这件事做完了，
// 这条是把四块整体搬过来之后的守门测试。
//
// 四块缺一不可，所以这里分开钉：
//   ① 资源真的嵌进程序集了（LogicalName 与 Writer 反查规则对得上）
//   ② 落盘路径是 `<项目>/<ProjectDirName>/workflow/…`，dev 环境不许写死 `.wishful-claw`
//   ③ 幂等 —— 用户改过的文件第二次不能被冲回模板原文（最易漏的一条）
//   ④ 不阻塞 —— workingFolder 为空时安静返回空列表，不抛

using System.Text;
using WishfulClaw.Infrastructure.Storage;
using WishfulClaw.Infrastructure.Workflow;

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
    var workflowRoot = Path.Combine(sandboxRoot, WishfulClawDataDir.ProjectDirName, "workflow");

    Check("首次调用写下了 4 个文件", created.Count == 4, $"实际 {created.Count}：{string.Join(", ", created)}");

    var expectedFiles = new[]
    {
        Path.Combine(workflowRoot, "dev-workflow.md"),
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
        Directory.Exists(Path.Combine(sandboxRoot, expectedDirName, "workflow")));

    // ③ 幂等：改过的文件不能被冲掉
    var specPath = Path.Combine(workflowRoot, "dev-workflow.md");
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
}
finally
{
    try { Directory.Delete(sandboxRoot, recursive: true); } catch { /* 清理失败不影响结论 */ }
}

Console.WriteLine(failures == 0 ? "\nT-144 全部通过" : $"\nT-144 失败 {failures} 项");
return failures == 0 ? 0 : 1;
