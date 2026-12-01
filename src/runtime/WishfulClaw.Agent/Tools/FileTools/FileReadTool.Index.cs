using System.Text;

namespace WishfulClaw.Agent.Tools.FileTools;

/// <summary>
/// T-538 刀 2：截断时附一份「结构索引」—— md 给标题树、代码给顶层符号、配置给顶层键。
///
/// ## 为什么需要它
///
/// 光给「continue with offset=824」还不够：模型手里没有地图，只能盲读第 2 段、第 3 段，
/// 一路读下去。而它真正想要的往往只是「这个文档里有没有讲 X 的那一节」。
///
/// ## 为什么是「零额外 IO」
///
/// 数总行数（T-348）本来就要把文件从头读到尾，索引在同一条循环里顺手收集 ——
/// 一行只做一次「首字符是不是空白」的廉价判断，命中的才做前缀比对。
///
/// ## 为什么把条数与字节都封顶
///
/// 一份 3000 行的代码文件能有两百个顶层符号。索引是**导航**，不是目录 ——
/// 40 条 / 4 KB 够模型找到落点，再多就是拿索引挤掉正文。
/// </summary>
public sealed partial class FileReadTool
{
    /// <summary>索引条目上限。</summary>
    private const int MaxIndexEntries = 40;

    /// <summary>索引文本的字节上限（UTF-8）。</summary>
    private const int MaxIndexBytes = 4 * 1024;

    /// <summary>单条标签的长度上限 —— 一条命名的函数签名不该有半页那么长。</summary>
    private const int MaxIndexLabelLength = 120;

    private enum StructureKind
    {
        None,
        Markdown,
        Code,
        KeyValue,
    }

    private readonly record struct StructureEntry(int Line, string Label);

    private static StructureKind StructureKindFor(string path)
    {
        return System.IO.Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".md" or ".mdx" => StructureKind.Markdown,
            ".cs" or ".ts" or ".tsx" or ".js" or ".mjs" or ".cjs" or ".rs" or ".py" or ".go"
                or ".java" or ".kt" or ".swift" or ".c" or ".h" or ".cpp" or ".hpp" or ".cc"
                or ".scala" or ".rb" or ".php" or ".lua" or ".dart" or ".m" => StructureKind.Code,
            ".yaml" or ".yml" or ".toml" or ".ini" or ".conf" => StructureKind.KeyValue,
            _ => StructureKind.None,
        };
    }

    /// <summary>
    /// 顶层符号的起始前缀。只认**行首无缩进**的声明 —— 缩进进去的成员属于上一个符号，
    /// 列出来只会把索引撑大。
    /// </summary>
    private static readonly string[] CodeDeclarationPrefixes =
    [
        "namespace ", "public ", "internal ", "private ", "protected ", "static ", "sealed ",
        "abstract ", "partial ", "class ", "struct ", "interface ", "record ", "enum ",
        "export ", "async ", "function ", "func ", "def ", "fn ", "pub ", "impl ", "mod ",
        "trait ", "const ", "let ", "var ", "type ", "val ", "object ", "override ",
    ];

    /// <summary>这一行是不是一个「结构点」；是的话给出给模型看的标签。</summary>
    private static bool TryReadStructureLine(StructureKind kind, string line, out string label)
    {
        label = string.Empty;
        if (line.Length == 0) return false;

        switch (kind)
        {
            case StructureKind.Markdown:
            {
                var hashes = 0;
                while (hashes < line.Length && line[hashes] == '#') hashes++;
                if (hashes is < 1 or > 6) return false;
                if (hashes >= line.Length || line[hashes] != ' ') return false;
                label = TrimLabel(line);
                return true;
            }

            case StructureKind.Code:
            {
                // 行首缩进 ⇒ 是成员，不是顶层符号
                if (char.IsWhiteSpace(line[0])) return false;
                // 注释、块尾、预处理指令都不是符号
                if (line[0] is '/' or '*' or '}' or '#' or ']' or '[' or '@') return false;
                if (line.Length > 200) return false;
                foreach (var prefix in CodeDeclarationPrefixes)
                {
                    if (line.StartsWith(prefix, System.StringComparison.Ordinal))
                    {
                        label = TrimLabel(line);
                        return true;
                    }
                }

                return false;
            }

            case StructureKind.KeyValue:
            {
                if (char.IsWhiteSpace(line[0])) return false;
                if (line.StartsWith('#')) return false;
                var isSection = line[0] == '[' && line[^1] == ']';
                var isKey = line[^1] == ':';
                if (!isSection && !isKey) return false;
                label = TrimLabel(line);
                return true;
            }

            default:
                return false;
        }
    }

    private static string TrimLabel(string line)
    {
        var trimmed = line.TrimEnd();
        return trimmed.Length <= MaxIndexLabelLength ? trimmed : trimmed[..MaxIndexLabelLength] + "…";
    }

    private static string StructureKindName(StructureKind kind) => kind switch
    {
        StructureKind.Markdown => "headings",
        StructureKind.Code => "top-level declarations",
        StructureKind.KeyValue => "top-level keys",
        _ => "entries",
    };

    /// <summary>
    /// 把索引写进尾部。`hits` 是**命中总数**，可能大于已收录的条数 —— 差额要明说，
    /// 否则模型会以为索引就是全部。
    /// </summary>
    private static void AppendStructureIndex(
        StringBuilder builder,
        StructureKind kind,
        IReadOnlyList<StructureEntry> entries,
        int hits)
    {
        if (entries.Count == 0) return;

        builder.Append(System.Environment.NewLine);
        builder.Append(
            $"[file structure — {hits} {StructureKindName(kind)} in the whole file; jump with offset]");
        builder.Append(System.Environment.NewLine);

        var bytes = 0;
        var listed = 0;
        foreach (var entry in entries)
        {
            var text = "  " + entry.Line.ToString(System.Globalization.CultureInfo.InvariantCulture)
                .PadLeft(7) + "  " + entry.Label;
            var textBytes = Encoding.UTF8.GetByteCount(text) + 1;
            if (bytes + textBytes > MaxIndexBytes)
            {
                break;
            }

            builder.Append(text);
            builder.Append(System.Environment.NewLine);
            bytes += textBytes;
            listed++;
        }

        if (hits > listed)
        {
            builder.Append($"  … {hits - listed} more not listed");
            builder.Append(System.Environment.NewLine);
        }
    }
}
