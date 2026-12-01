using System;

using System.Buffers;

using System.Globalization;

using System.IO;

using System.Text;

using System.Security.Cryptography;

using System.Text.Json;

using System.Threading.Tasks;

using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;



namespace WishfulClaw.Agent.Tools.FileTools;



using static WishfulClaw.Agent.Tools.ToolHelpers;



/// <summary>

/// Read file contents with optional line range.

/// Adapted from WishfulClaw AgentRuntimeNativeToolExecutor.ReadAsync.

/// </summary>

public sealed partial class FileReadTool : IToolExecutor

{

    private const int DefaultLimit = 2_000;

    /// <summary>
    /// T-538：单次 Read 的**字节预算**（96 KB）。行数不是成本单位 —— 一行 minified JSON
    /// 就能顶掉整个预算，所以窗口按字节切、按整行对齐。
    ///
    /// 为什么可以比全局的 32 KB 宽：Read 自己会切窗并给出准确的继续位置，
    /// 而全局限流是「头 16 KB + 尾 16 KB」——中段连读都读不到。详见
    /// <c>ToolCallProcessor.OutputLimit</c> 里 Read 的豁免。
    /// </summary>
    private const int MaxWindowBytes = 96 * 1024;

    /// <summary>
    /// T-305：文件 revision = 全文字节的 SHA-256（含 BOM、含行尾），小写十六进制。
    ///
    /// 为什么是全文 hash 而不是 size+mtime（裁定见 T-305 §4.5-1）：mtime 在 Windows 上精度
    /// 与语义都不可靠，dsh-ops 也只把它当辅助证据。Read 本来就是顺序读完整个文件，
    /// 顺路流式计算即可，不需要二次 IO。
    /// </summary>
    public static string ComputeRevision(byte[] bytes)
    {
        return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    }

    /// <summary>单张图内联上限（S-145）：超限只回路径与尺寸，不塞 base64。</summary>
    private const long MaxInlineImageBytes = 5 * 1024 * 1024;



    public string Name => "Read";



    public string Description => "Read the contents of a file. Supports line range via offset and limit parameters. Returns content with line numbers. Image files (.png/.jpg/.jpeg/.webp/.gif) are returned as an image you can see directly; .bmp/.tiff/.ico are described by path, size and format only, because upstream model APIs do not accept them — convert them to png/jpeg first if the pixels matter. .svg is read as text. Video files (.mp4/.webm/.mov/.mkv/.avi/.ogv/.m4v/...) are sampled into a few frames spread across their duration and returned as images. offset/limit do not apply to images or videos.";



    public string[]? VisibleScopes => ToolVisibilityScopes.Everywhere;

    public bool IsCore => true;

    public JsonElement InputSchema { get; } = ParseSchema(

        """{"type":"object","properties":{"file_path":{"type":"string","description":"The path to the file to read"},"offset":{"type":"integer","description":"Line number to start reading from (1-based)","default":1},"limit":{"type":"integer","description":"Maximum number of lines to read (default 2000). The real bound is a 96 KB byte budget: the window is filled line by line until the budget runs out, and the trailing note says which limit stopped it and where to continue.","default":2000}},"required":["file_path"]}""");



    public async Task<ToolResult> ExecuteAsync(JsonElement input, ToolExecutionContext context)

    {

        var path = ResolveFilePath(input, context);

        if (string.IsNullOrWhiteSpace(path))

        {

            return new ToolResult("Read requires a non-empty file_path", true);

        }



        if (Directory.Exists(path))

        {

            return new ToolResult($"Read expected a file but found a directory. Use LS for: {path}", true);

        }



        if (!File.Exists(path))

        {

            return new ToolResult($"File not found: {path}", true);

        }

        // S-145: 图像走 base64 分支 —— 模型直接看到像素，而不是把 PNG 当 UTF-8 读出乱码。
        var imageMediaType = ImageFileProbe.MediaTypeFor(path);
        if (imageMediaType is not null)
        {
            return ReadImage(path, imageMediaType);
        }

        // S-145 §六: 视频走抽帧分支 —— 解码器只在渲染端，帧靠反向请求取回来。
        var videoMediaType = VideoFileProbe.MediaTypeFor(path);
        if (videoMediaType is not null)
        {
            return await ReadVideoAsync(path, videoMediaType, context);
        }



        try

        {

            var offset = Math.Max(1, GetInt(input, "offset", 1));

            // T-538：`limit` 不再静默夹到 2000 —— 真正的上限是**字节预算**
            // （`MaxWindowBytes`），行数只是附加约束。夹紧是有害的：模型传 limit: 5000
            // 想一次读完，被悄悄压成 2000，得到的尾部提示还说「continue with offset=2001」，
            // 它没有理由怀疑有人替它改了参数。
            var limit = Math.Max(1, GetInt(input, "limit", DefaultLimit));

            // T-305：revision 必须是**整个文件**的 hash，而不是读到的这段窗口 ——
            // 模型拿着它去 Edit 时，比对的也是整份文件。同一趟顺序读里顺路算，不二次 IO。
            byte[] fileBytes;
            using (var hashInput = File.OpenRead(path))
            {
                using var hasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                var buffer = new byte[64 * 1024];
                int read;
                while ((read = await hashInput.ReadAsync(buffer, context.CancellationToken)) > 0)
                {
                    hasher.AppendData(buffer, 0, read);
                }
                fileBytes = hasher.GetHashAndReset();
            }

            var revision = Convert.ToHexString(fileBytes).ToLowerInvariant();

            // T-538 刀 1：按**字节预算**切窗口，整行对齐。
            //
            // 以前是「最多 2000 行」，但行不是成本单位 —— 一行 minified JSON 就能顶掉
            // 整个预算。现在从 `offset` 起逐行累加，装到 `MaxWindowBytes` 为止，
            // 绝不写半行；单行本身超预算时允许它独占一窗（否则 minified 文件永远读不到）。
            //
            // 同一趟里顺手把总行数数到底（T-348）：尾部那句「of N」必须是真的 N，
            // 否则模型会把「读到 2000 行」当成「文件就 2000 行」。
            var window = new List<(int Number, string Text)>();
            var totalLines = 0;
            var windowBytes = 0;
            var stoppedByBudget = false;

            // T-538 刀 2：结构索引在同一趟扫描里顺手收集（数总行数本来就要读到底，零额外 IO）。
            var structureKind = StructureKindFor(path);
            var structure = new List<StructureEntry>();
            var structureHits = 0;

            using (var reader = new StreamReader(path, Encoding.UTF8))
            {
                string? line;
                var lineNumber = 0;

                while ((line = reader.ReadLine()) is not null)
                {
                    lineNumber++;
                    totalLines = lineNumber;

                    // 先收索引再看窗口 —— 索引要盖的是整个文件，不是这一窗
                    if (structureKind != StructureKind.None &&
                        TryReadStructureLine(structureKind, line, out var structureLabel))
                    {
                        structureHits++;
                        if (structure.Count < MaxIndexEntries)
                        {
                            structure.Add(new StructureEntry(lineNumber, structureLabel));
                        }
                    }

                    if (lineNumber < offset) continue;
                    if (lineNumber >= offset + limit) continue;
                    if (stoppedByBudget) continue;

                    // 行号（≤7 位）+ Tab + 换行 ≈ 10 字节，按行算比按字符算准
                    var lineBytes = Encoding.UTF8.GetByteCount(line) + 10;
                    if (window.Count > 0 && windowBytes + lineBytes > MaxWindowBytes)
                    {
                        stoppedByBudget = true;
                        continue;
                    }

                    window.Add((lineNumber, line));
                    windowBytes += lineBytes;
                }
            }

            // T-348：越界按错误回，不静默给个只剩 revision 的空结果（那看起来像空文件）。
            if (totalLines > 0 && offset > totalLines)
            {
                return new ToolResult(
                    $"offset {offset} is past the end of {path}: the file has {totalLines} line(s). Nothing was read.",
                    true);
            }

            var shownEnd = window.Count == 0 ? offset - 1 : window[^1].Number;
            var truncated = window.Count > 0 && shownEnd < totalLines;

            var width = Math.Max(6, shownEnd.ToString(CultureInfo.InvariantCulture).Length);
            var builder = new StringBuilder(windowBytes + 256);
            foreach (var (number, text) in window)
            {
                if (builder.Length > 0)
                {
                    builder.Append('\n');
                }

                builder.Append(number.ToString(CultureInfo.InvariantCulture).PadLeft(width));
                builder.Append('\t');
                builder.Append(text);
            }

            // T-305：revision 走正文尾部的一行 meta，而不是混进每一行。
            // 原因：Read 的输出格式（行号 + Tab + 原文）是 Edit 的匹配依据，
            // 动它等于让所有存量提示词失效。meta 放前面会让「第一行就是内容」的
            // 假设（很多模型这么读）失效，所以放**最后**。
            builder.Append(System.Environment.NewLine);

            // T-348 / T-538：空文件与截断都必须在尾部说清楚，revision 始终是最后一行的位置不变。
            if (totalLines == 0)
            {
                builder.Append("[empty file]");
                builder.Append(System.Environment.NewLine);
            }
            else if (truncated)
            {
                // 「被谁截的」必须说明：字节预算撞上 vs 模型自己给的 limit 撞上，
                // 这两种情况模型该做的下一步完全不同。
                var reason = stoppedByBudget
                    ? $"; stopped at the {MaxWindowBytes / 1024} KB byte budget"
                    : string.Empty;
                builder.Append(
                    $"[showing lines {offset}-{shownEnd} of {totalLines}; continue with offset={shownEnd + 1}{reason}]");
                builder.Append(System.Environment.NewLine);

                // T-538 刀 2：真被截断时才给地图 —— 一次读完的文件不该为索引付费。
                AppendStructureIndex(builder, structureKind, structure, structureHits);
            }

            builder.Append($"[revision: {revision}]");

            return new ToolResult(builder.ToString());

        }

        catch (Exception ex) when (ex is not OperationCanceledException)

        {

            return new ToolResult($"Failed to read file: {ex.Message}", true, ex.Message);

        }

    }



    /// <summary>
    /// 图像分支（S-145）：产出 [text, image] content 数组。文本那行说清「读到的是哪张图、多大、
    /// 什么格式」并给事件/日志当摘要，图像块才是模型看到的像素。
    ///
    /// S-236（2026-10-27）：**不再看 supportsVision 拒图**。那张本地能力表追不上新模型、反代渠道、
    /// 用户自定义模型，也压不住跨 provider 同名 id 的串号（同一个 glm-5.3 在四个渠道里标法不一），
    /// 于是「截图能识图、Read 不能」这种自相矛盾的现场反复出现。
    /// 现在一律附像素，能不能收由上游回答；上游若回「不支持图像」，
    /// <c>ImageInputErrors</c> 认出来后在 AgentLoop 剥图重试（档 2）。
    ///
    /// 唯一还留着的降级是「文件太大」，那是传输与计费边界，不是能力判断。
    ///
    /// S-264（2026-10-29）：**按真实签名判，不信扩展名。** 修前这条路径只看扩展名：
    /// `foo.png` 里装着 svg / html / 半截数据时，`MediaTypeFor` 照样给 `image/png`，
    /// 过完白名单闸就贴上标签送上游，换回 400 `unsupported image`，坏块留历史每轮重发。
    /// 现在先问 <see cref="ImageFileProbe.DetectMediaTypeFromFile"/>「字节实际是什么」，
    /// 按五档分流 —— 只有「认不出」才判读图失败，扩展名骗人要按真实格式**纠正**后照发
    /// （用户截图后手动改名是常事，报「读图失败」才是误报）。
    ///
    /// S-266（2026-10-29）：补上第五档「签名对但没写完」。签名在文件开头，截断的文件照样合法，
    /// 所以前一档判据天生够不着它 —— 这类脏图以前一路内联出去再换 400，
    /// 现在由 <see cref="ImageFileProbe.HasCompleteContainer"/> 按尾部结束标记拦下，判读图失败。
    ///
    /// 判据只认签名不认尺寸：`TryReadSize` 返回 false 只代表「SOF 不在前 4 KB」，
    /// 一张带大 EXIF 的合法 JPEG 就会落到那里 —— 拿它当脏图判据必误杀。
    /// </summary>
    public static JsonElement WriteSchema { get; } = ParseSchema(

        """{"type":"object","properties":{"file_path":{"type":"string","description":"The path to the file to write"},"content":{"type":"string","description":"The content to write to the file"},"expectedRevision":{"type":"string","description":"Optional. The `revision` reported by a previous Read of this file. When given, the write is rejected with REVISION_CONFLICT if the file changed since that read. Omit it only when you intend an unconditional overwrite — an unconditional overwrite cannot detect concurrent changes."}},"required":["file_path","content"]}""");



    public static JsonElement EditSchema { get; } = ParseSchema(

        """{"type":"object","properties":{"file_path":{"type":"string","description":"The path to the file to edit"},"startLine":{"type":"integer","description":"Alternative addressing form. First line to replace, 1-based, using the SAME numbering as the line-numbered Read output. When given, old_string/edits must NOT be given, and expectedRevision is mandatory. Omit endLine to replace just this one line."},"endLine":{"type":"integer","description":"Alternative addressing form. Last line to replace, inclusive. Defaults to startLine. Must be >= startLine and within the file; out-of-range is an error, not a clamp."},"newText":{"type":"string","description":"Alternative addressing form. Replacement text for startLine..endLine. Empty string deletes those lines together with their line endings. Its \\n are rewritten to the line ending of the replaced span."},"old_string":{"type":"string","description":"Legacy single-edit form. The exact text to find and replace. Must come from the file itself, not from the line-numbered Read output — strip the leading spaces, line number and tab. It must occur exactly once outside replace_all. Ignored when `edits` is given. Line endings are matched tolerantly: a \\n here matches a \\r\\n on disk."},"new_string":{"type":"string","description":"Legacy single-edit form. The replacement text. Ignored when `edits` is given."},"replace_all":{"type":"boolean","description":"Legacy single-edit form. Replace all occurrences. Default: false","default":false},"edits":{"type":"array","maxItems":100,"description":"Preferred form: apply several disjoint changes in ONE call, atomically. If any entry is missing, ambiguous (occurs more than once) or overlaps another, the whole call is rejected and nothing is written. Each entry matches exactly once against the file's current bytes; original line endings and BOM outside the matched spans are preserved byte for byte.","items":{"type":"object","properties":{"oldText":{"type":"string","description":"Exact text to replace. Must occur exactly once in the file. Line endings are matched tolerantly against the file."},"newText":{"type":"string","description":"Replacement text. Empty string deletes the matched span."}},"required":["oldText","newText"]}},"expectedRevision":{"type":"string","description":"Optional for old_string/edits. The `revision` reported by a previous Read of this file. When given, a stale revision rejects the edit with REVISION_CONFLICT and changes nothing on disk. MANDATORY when using startLine — line numbers drift on any external change."}},"required":["file_path"]}""");

    public static JsonElement SaveImageSchema { get; } = ParseSchema(

        """{"type":"object","properties":{"source_path":{"type":"string","description":"Path of the image file to copy — a generated image or a screenshot."},"file_path":{"type":"string","description":"Destination path in the workspace."},"overwrite":{"type":"boolean","description":"Replace the target if it already exists. Default: false.","default":false}},"required":["source_path","file_path"]}""");

}

