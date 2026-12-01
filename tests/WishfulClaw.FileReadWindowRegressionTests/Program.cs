// T-538 回归：Read 不该被「百分百截断」掉。
//
// 缺陷形态（dev 真机）：读一份 2000+ 行的代码文件或 md，永远只看到开头一小段，
// 尾部给一句「truncated」——模型既看不到全文，也不知道该跳到哪一行，只能盲读第 2 段、第 3 段。
//
// 本套件钉三件事：
//   ① 切窗按**字节预算**、整行对齐，尾部给出准确的 `continue with offset=N`（刀 1）；
//   ② 截断时附一份**结构索引**（md 标题 / 代码顶层符号），让模型一跳到位（刀 2）；
//   ③ Read 不再吃全局 32 KB 腰斩 —— 它自己管预算，通用闸不重复砍一刀（刀 3）。
//
// 约定：失败断言打 FAIL，最后一行打 "passed: N, failed: M"，非零退出码表示失败
// （scripts/run-tests.mjs 按退出码判定，按 "passed: N" 取计数）。

using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using WishfulClaw.Agent;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

var passed = 0;
var failed = 0;

void Check(bool condition, string label)
{
    if (condition)
    {
        passed++;
        return;
    }

    failed++;
    Console.WriteLine($"FAIL {label}");
}

var root = Path.Combine(Path.GetTempPath(), "wc-t538-" + Guid.NewGuid().ToString("N")[..8]);
Directory.CreateDirectory(root);

try
{
    RunWindowSuite(root);
    RunStructureIndexSuite(root);
    RunNoGlobalCapSuite(root);
}
finally
{
    try { Directory.Delete(root, true); } catch { /* 临时目录，删不掉就算了 */ }
}

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;

// ── 刀 1：按字节切窗 ────────────────────────────────────────────────────────

void RunWindowSuite(string dir)
{
    // 1. limit 不再被静默夹到 2000：4000 个短行（总量远小于 96 KB）必须一次读完
    var many = Path.Combine(dir, "many-lines.txt");
    var manyLines = Enumerable.Range(1, 4000).Select(i => $"line-{i:D4}").ToArray();
    File.WriteAllLines(many, manyLines, new UTF8Encoding(false));

    var oneShot = Read(many, limit: 5000);
    Check(!oneShot.IsError, "4000 行整读不报错");
    Check(oneShot.Content.Contains("line-4000", StringComparison.Ordinal),
        "limit=5000 时 4000 行全部给到（不被静默夹到 2000）");
    Check(!oneShot.Content.Contains("continue with offset=", StringComparison.Ordinal),
        "一次读完不许冒出继续位置提示");
    Check(oneShot.Content.Contains("of 4000", StringComparison.Ordinal)
          || !oneShot.Content.Contains("[showing lines", StringComparison.Ordinal),
        "读完的尾部不该自称 'of 4000' 的截断段");

    // 2. 长行文件：每行 200 字节 × 2000 行 ≈ 400 KB，一个窗口装不下 ⇒ 必须截断
    var longLines = Path.Combine(dir, "long-lines.txt");
    var longLine = new string('x', 200);
    File.WriteAllLines(longLines, Enumerable.Repeat(longLine, 2000), new UTF8Encoding(false));

    var windowed = Read(longLines, limit: 5000);
    Check(!windowed.IsError, "长行文件读第一窗不报错");
    var continueAt = Regex.Match(windowed.Content, @"continue with offset=(\d+)");
    Check(continueAt.Success, "装不下时必须给出继续位置");

    if (continueAt.Success)
    {
        var next = int.Parse(continueAt.Groups[1].Value);
        Check(next > 1 && next < 2000, $"继续位置必须落在中间（实得 {next}）");

        // 3. 第二窗紧接第一窗，不重不漏
        var second = Read(longLines, offset: next, limit: 5000);
        var firstShown = Regex.Match(windowed.Content, @"\[showing lines (\d+)-(\d+) of 2000");
        Check(firstShown.Success, "截断提示必须带 'showing lines A-B of 2000'");
        if (firstShown.Success)
        {
            var shownEnd = int.Parse(firstShown.Groups[2].Value);
            Check(next == shownEnd + 1, $"offset 必须正好接在已展示的末行之后（shownEnd={shownEnd}, next={next}）");
        }

        // 第二窗的第一行就是第 next 行 ⇒ 行号前缀要能对上
        Check(second.Content.TrimStart().StartsWith(next.ToString(), StringComparison.Ordinal),
            "第二窗第一行行号必须正好是继续位置");
        Check(Encoding.UTF8.GetByteCount(windowed.Content) <= 100 * 1024,
            $"单窗正文必须受预算约束（实得 {Encoding.UTF8.GetByteCount(windowed.Content)} 字节）");
    }

    // 4. 单行就超预算（minified JSON）：至少要给它独占一窗，不能返回空
    var minified = Path.Combine(dir, "minified.json");
    File.WriteAllText(minified, "{\"k\":\"" + new string('y', 200_000) + "\"}", new UTF8Encoding(false));
    var huge = Read(minified, limit: 5000);
    Check(!huge.IsError && huge.Content.Contains("yyyy", StringComparison.Ordinal),
        "单行超预算时允许它独占一窗（否则 minified 永远读不到）");

    // 5. offset 越界按错误回，不静默给空结果
    var past = Read(many, offset: 9999);
    Check(past.IsError && past.Content.Contains("9999", StringComparison.Ordinal),
        "offset 越界必须报错并说清行数");
}

// ── 刀 2：结构索引 ──────────────────────────────────────────────────────────

void RunStructureIndexSuite(string dir)
{
    // 6. md：截断时给标题树 + 行号
    var doc = Path.Combine(dir, "big-doc.md");
    var md = new StringBuilder();
    for (var section = 1; section <= 12; section++)
    {
        md.AppendLine($"## 第 {section} 节");
        for (var line = 0; line < 200; line++)
        {
            md.AppendLine($"正文第 {section}-{line} 行，" + new string('内', 20));
        }
    }
    File.WriteAllText(doc, md.ToString(), new UTF8Encoding(false));

    var mdRead = Read(doc, limit: 5000);
    Check(mdRead.Content.Contains("[file structure", StringComparison.Ordinal),
        "md 截断时必须附结构索引");
    Check(mdRead.Content.Contains("headings", StringComparison.Ordinal),
        "md 索引必须标明条目类型（headings）");
    Check(mdRead.Content.Contains("## 第 1 节", StringComparison.Ordinal),
        "索引条目必须是标题原文，不是脱敏后的名字");

    // 7. 小 md 一次读完 ⇒ 不附索引（不该为没截断的文件付费）
    var small = Path.Combine(dir, "small.md");
    File.WriteAllText(small, "# 标题\n正文\n", new UTF8Encoding(false));
    var smallRead = Read(small);
    Check(!smallRead.Content.Contains("[file structure", StringComparison.Ordinal),
        "一次读完的文件不该附结构索引");

    // 8. 代码：只索引行首无缩进的顶层声明
    var code = Path.Combine(dir, "big-code.cs");
    var source = new StringBuilder();
    for (var type = 1; type <= 60; type++)
    {
        source.AppendLine($"public sealed class Widget{type:D2}");
        source.AppendLine("{");
        source.AppendLine($"    private const string Inner{type:D2} = \"{new string('z', 120)}\";");
        for (var member = 0; member < 60; member++)
        {
            source.AppendLine($"    public void Method{type:D2}_{member:D2}() {{ }}");
        }
        source.AppendLine("}");
    }
    File.WriteAllText(code, source.ToString(), new UTF8Encoding(false));

    var codeRead = Read(code, limit: 5000);
    Check(codeRead.Content.Contains("[file structure", StringComparison.Ordinal),
        "代码截断时必须附结构索引");

    // 断言只能看**索引区段**：窗口正文里本来就有那些缩进成员。
    var indexStart = codeRead.Content.IndexOf("[file structure", StringComparison.Ordinal);
    var indexText = indexStart < 0 ? string.Empty : codeRead.Content[indexStart..];

    Check(indexText.Contains("top-level declarations", StringComparison.Ordinal),
        "代码索引必须标明条目类型");
    Check(indexText.Contains("public sealed class Widget01", StringComparison.Ordinal),
        "顶层类型必须进索引");
    Check(!indexText.Contains("public void Method01_00", StringComparison.Ordinal),
        "缩进成员不许进索引（那会把索引撑成目录）");
    Check(indexText.Contains("more not listed", StringComparison.Ordinal),
        "超出条数上限时必须明说还有多少没列（否则模型以为索引就是全部）");

    // 9. 配置：顶层键也认
    var conf = Path.Combine(dir, "big.conf");
    var ini = new StringBuilder();
    for (var section = 1; section <= 40; section++)
    {
        ini.AppendLine($"[section-{section}]");
        for (var key = 0; key < 40; key++)
        {
            ini.AppendLine($"key-{key} = {new string('v', 100)}");
        }
    }
    File.WriteAllText(conf, ini.ToString(), new UTF8Encoding(false));
    var confRead = Read(conf, limit: 5000);
    Check(confRead.Content.Contains("[file structure", StringComparison.Ordinal),
        "配置截断时必须附结构索引");
    Check(confRead.Content.Contains("[section-1]", StringComparison.Ordinal),
        "段名必须进索引");
}

// ── 刀 3：Read 不吃全局 32 KB 腰斩 ──────────────────────────────────────────

void RunNoGlobalCapSuite(string dir)
{
    // 10. Read 的真实窗口输出（≈96 KB）必须原样穿过通用闸
    var big = Path.Combine(dir, "cap.txt");
    File.WriteAllLines(big, Enumerable.Repeat(new string('q', 200), 600), new UTF8Encoding(false));
    var read = Read(big, limit: 5000);

    Check(Encoding.UTF8.GetByteCount(read.Content) > 32 * 1024, "样本必须真的超过 32 KB 才有意义");
    var afterLimit = ToolCallProcessor.ApplyToolOutputLimit(
        ToolCall("Read"), read.Content, "session-1");
    Check(afterLimit.Length == read.Content.Length,
        "Read 的输出不许被全局截断再砍一刀（它自己已经切好了）");
    Check(!afterLimit.Contains("[tool output truncated", StringComparison.Ordinal),
        "Read 的输出不许出现全局截断提示");

    // 11. 反证：同样大小的非检索工具输出照旧被限流
    var bash = ToolCallProcessor.ApplyToolOutputLimit(
        ToolCall("Bash"), new string('b', 200_000), "session-1");
    Check(bash.Length < 200_000, "非检索工具的大输出必须照旧被限流（别顺手放开了）");
}

// ── 辅助 ────────────────────────────────────────────────────────────────────

ToolResult Read(string path, int? offset = null, int? limit = null)
{
    var payload = new System.Collections.Generic.Dictionary<string, object> { ["file_path"] = path };
    if (offset is not null) payload["offset"] = offset.Value;
    if (limit is not null) payload["limit"] = limit.Value;

    using var document = JsonDocument.Parse(JsonSerializer.Serialize(payload));
    return new FileReadTool()
        .ExecuteAsync(document.RootElement.Clone(), new ToolExecutionContext(WorkingFolder: root))
        .GetAwaiter()
        .GetResult();
}

static AgentRuntimeNativeToolCall ToolCall(string name)
{
    using var document = JsonDocument.Parse("{}");
    return new AgentRuntimeNativeToolCall("call-1", name, document.RootElement.Clone());
}
