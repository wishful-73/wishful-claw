using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-349 回归：`edits[]` 与老三参数同时给出时必须**报错**，不许静默挑一个。
///
/// `LineRangeEdit.TryRead` 早就把「行号 × 内容寻址」的互斥做成了硬拒（判据 1）。
/// 但同一层的另一半漏了：`edits[]` 与 `old_string`/`new_string`/`replace_all` 同时出现时，
/// `ReadEdits` 只读 `edits[]`，老二参数被**静默丢掉**。模型看到 success:true，
/// 合理地以为两处都改了 —— 实际上有一处一个字节都没动。
///
/// 这一组锁五件事：
/// 1. `edits` + `old_string` ⇒ 报错，且说明「二选一」；
/// 2. `edits` + `new_string` / `replace_all` ⇒ 同样报错；
/// 3. 只给 `edits` ⇒ 正常（不许因为加校验把批量路径弄废，T-305 #batch1 的教训）；
/// 4. 只给 `old_string` ⇒ 正常；
/// 5. 行号 × 内容寻址的既有硬拒不退化。
/// </summary>
internal static partial class Program
{
    private static Task<ToolResult> RunEditRaw(string path, Dictionary<string, object> extra)
    {
        var json = new Dictionary<string, object> { ["file_path"] = path };
        foreach (var (key, value) in extra)
        {
            json[key] = value;
        }

        return new FileEditTool().ExecuteAsync(ToJson(json), Context());
    }

    private static void RunEditAmbiguitySuite(string root)
    {
        var seed = "alpha\nbeta\ngamma\n";

        static (string Old, string New)[] Edits() =>
            [("alpha", "ALPHA"), ("gamma", "GAMMA")];

        // ── 判据 1/2/3：edits + 任一老二参数 ──
        var mixes = new (string Key, object Value)[]
        {
            ("old_string", "beta"),
            ("new_string", "BETA"),
            ("replace_all", true),
        };

        var index = 0;
        foreach (var (key, value) in mixes)
        {
            index++;
            var path = NewFile(root, $"t349-mix-{index}.txt", seed);
            var mixed = RunEditRaw(path, new Dictionary<string, object>
            {
                ["edits"] = Edits().Select(e => new Dictionary<string, object>
                {
                    ["oldText"] = e.Old,
                    ["newText"] = e.New
                }).ToArray(),
                [key] = value,
            }).GetAwaiter().GetResult();

            Check(mixed.IsError,
                $"#t349-{index} edits + {key} 必须报错（现在静默只认 edits）");
            Check(File.ReadAllText(path) == seed,
                $"#t349-{index}b edits + {key} 报错时磁盘一个字节都不动");
        }

        // ── 判据 4：只给 edits ⇒ 正常 ──
        {
            var path = NewFile(root, "t349-edits-only.txt", seed);
            var ok = RunEdits(path, Edits()).GetAwaiter().GetResult();
            Check(!ok.IsError, $"#t349-4 只给 edits 必须正常（实得：{Truncate(ok.Content)}）");
            Check(File.ReadAllText(path).Contains("ALPHA") && File.ReadAllText(path).Contains("GAMMA"),
                "#t349-5 两处都改了");
        }

        // ── 判据 6：只给 old_string ⇒ 正常 ──
        {
            var path = NewFile(root, "t349-legacy.txt", seed);
            var ok = RunEdit(path, "beta", "BETA").GetAwaiter().GetResult();
            Check(!ok.IsError, "#t349-6 只给 old_string 必须正常");
            Check(File.ReadAllText(path).Contains("BETA"), "#t349-7 老三参数确实改了");
        }

        // ── 判据 8：行号 × 内容寻址的既有硬拒不退化 ──
        {
            var path = NewFile(root, "t349-range-mix.txt", seed);
            var revision = RevisionIn(RunRead(path).GetAwaiter().GetResult().Content);
            var mixed = RunEditRaw(path, new Dictionary<string, object>
            {
                ["startLine"] = 2,
                ["newText"] = "BETA",
                ["expectedRevision"] = revision,
                ["old_string"] = "beta",
            }).GetAwaiter().GetResult();

            Check(mixed.IsError, "#t349-8 行号 + old_string 必须报错（T-334 判据 1）");
            Check(File.ReadAllText(path) == seed, "#t349-9 报错时磁盘不动");
        }
    }
}
