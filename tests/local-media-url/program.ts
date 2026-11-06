/*
 * oc-media:// 解析与白名单（S-224）。
 *
 * 存在理由：这条协议对渲染端开放了「按路径读任意文件」的能力，解析规则一旦放宽
 * （host 不校验、扩展名不白名单），就等于给页面一个无限制的文件读取通道。
 * 纯函数拆出来的唯一目的就是让这些边界能被钉住。
 *
 * 钉死四组：
 *   ① 正常解析 + 编码还原（含 Windows 反斜杠、空格、中文路径）；
 *   ② 协议名 / host / 空路径 / 解码失败一律返回 null；
 *   ③ 扩展名白名单只放媒体类型；
 *   ④ 与渲染端 filePathToMediaUrl 的编码格式对齐（往返一致）。
 */

import assert from 'node:assert/strict'
import {
  ALLOWED_MEDIA_EXTENSIONS,
  LOCAL_MEDIA_SCHEME,
  guessMediaTypeFromPath,
  isAllowedMediaPath,
  parseMediaUrlPath
} from '../../src/main/lib/local-media-url'
import { filePathToMediaUrl, isLocalMediaUrl } from '../../src/renderer/src/lib/local-media-url'

let checks = 0

function checkEqual<T>(actual: T, expected: T, description: string): void {
  checks += 1
  assert.equal(actual, expected, `${description}（期望 ${String(expected)}，实得 ${String(actual)}）`)
}

// 必须直接用渲染端那个函数，不许在这里复刻编码模板 ——
// 否则「渲染端换了编码格式 → 重启后图片全裂」这类回归，测试照样全绿。
const mediaUrl = filePathToMediaUrl

// ─── 1. 正常解析与还原 ───

// 盘符路径只在 Windows 上成立：`parseMediaUrlPath` 里的 `isAbsolute` 来自平台
// `path`，POSIX 会把 `C:\...` 判成相对路径而直接返回 null。CI 跑在
// ubuntu-latest，所以这类断言必须按平台隔离 —— 否则红的是测试自身的平台假设，
// 不是被测代码。
if (process.platform === 'win32') {
  const windowsPath = 'C:\\Users\\me\\.wishful-claw\\images\\2026-10\\9f2c1a7b3e5d4c60.png'
  checkEqual(parseMediaUrlPath(mediaUrl(windowsPath)), windowsPath, 'Windows 路径往返一致')
}

const spacedPath = '/home/me/My Pictures/a b.png'
checkEqual(parseMediaUrlPath(mediaUrl(spacedPath)), spacedPath, '含空格路径往返一致')

const cjkPath = '/home/me/图片/截图.png'
checkEqual(parseMediaUrlPath(mediaUrl(cjkPath)), cjkPath, '含中文路径往返一致')

// ─── 2. 非法输入一律 null ───

checkEqual(parseMediaUrlPath('https://example.com/a.png'), null, '外部协议不认')
checkEqual(parseMediaUrlPath('file:///tmp/a.png'), null, 'file 协议不认')
checkEqual(parseMediaUrlPath('not a url'), null, '非 URL 字符串不认')
checkEqual(
  parseMediaUrlPath(`${LOCAL_MEDIA_SCHEME}://evil/${encodeURIComponent('/etc/passwd')}`),
  null,
  'host 不是 local 时拒绝'
)
checkEqual(parseMediaUrlPath(`${LOCAL_MEDIA_SCHEME}://local/`), null, '空路径拒绝')
checkEqual(parseMediaUrlPath(`${LOCAL_MEDIA_SCHEME}://local/%E0%A4%A`), null, '解码失败的百分号序列拒绝')

// ─── 2b. 路径形态约束（协议不该比既有 IPC 更宽松） ───

checkEqual(parseMediaUrlPath(mediaUrl('a.png')), null, '相对路径拒绝')
checkEqual(parseMediaUrlPath(mediaUrl('images/a.png')), null, '相对多段路径拒绝')
checkEqual(
  parseMediaUrlPath(`${LOCAL_MEDIA_SCHEME}://local/${encodeURIComponent('/a/../b.png')}`),
  null,
  '含 .. 段拒绝'
)
// 这两条同样只在 Windows 上有意义：POSIX 下 `C:\a\..\b.png` 和
// `\\server\share\a.png` 都不是绝对路径，会在 `isAbsolute` 那一关就返回 null，
// 根本走不到「`..` 段」和「UNC」的判定 —— 断言虽然还是绿的，测的却不是那两条规则。
if (process.platform === 'win32') {
  checkEqual(
    parseMediaUrlPath(`${LOCAL_MEDIA_SCHEME}://local/${encodeURIComponent('C:\\a\\..\\b.png')}`),
    null,
    'Windows 反斜杠 .. 段同样拒绝'
  )
  checkEqual(parseMediaUrlPath(mediaUrl('\\\\server\\share\\a.png')), null, 'UNC 路径拒绝')
}
checkEqual(parseMediaUrlPath(mediaUrl('//server/share/a.png')), null, '正斜杠 UNC 也拒绝')

// ─── 3. 扩展名白名单 ───

for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.mp4', '.webm']) {
  checkEqual(isAllowedMediaPath(`/tmp/a${ext}`), true, `${ext} 允许`)
}
for (const ext of ['.exe', '.txt', '.dll', '.json', '.zip']) {
  checkEqual(isAllowedMediaPath(`/tmp/a${ext}`), false, `${ext} 拒绝`)
}
checkEqual(isAllowedMediaPath('/tmp/a'), false, '无扩展名拒绝')
checkEqual(isAllowedMediaPath('/tmp/A.PNG'), true, '大小写不敏感')

// ─── 4. 白名单本身不含可执行类型（防后来者手滑扩充） ───

for (const forbidden of ['.exe', '.dll', '.bat', '.cmd', '.ps1', '.sh', '.js']) {
  checkEqual(
    (ALLOWED_MEDIA_EXTENSIONS as readonly string[]).includes(forbidden),
    false,
    `白名单不得包含 ${forbidden}`
  )
}

// ─── 5. 兜底分支的 Content-Type 映射 ───

checkEqual(guessMediaTypeFromPath('C:\\a\\b.png'), 'image/png', 'png → image/png')
checkEqual(guessMediaTypeFromPath('/tmp/a.JPG'), 'image/jpeg', '大写 JPG 仍是 image/jpeg')
checkEqual(guessMediaTypeFromPath('/tmp/a.jpeg'), 'image/jpeg', 'jpeg → image/jpeg')
checkEqual(guessMediaTypeFromPath('/tmp/a.webp'), 'image/webp', 'webp → image/webp')
checkEqual(guessMediaTypeFromPath('/tmp/a.mp4'), 'video/mp4', 'mp4 → video/mp4')
checkEqual(
  guessMediaTypeFromPath('/tmp/a.unknown'),
  'application/octet-stream',
  '未知扩展名按二进制流'
)
checkEqual(guessMediaTypeFromPath('/tmp/a'), 'application/octet-stream', '无扩展名按二进制流')

// ─── 6. T-087：Tauri 壳里的地址形态 ───

/*
 * Tauri 的 WebView2 只拦得住 `http://oc-media.*` 形式的请求（wry 的
 * workaround），所以渲染端在 Tauri 下必须换发 http 形态；而 wry 交给壳
 * handler 之前又会把前缀还原成 `oc-media://localhost/local/...`。
 *
 * 下面两条钉的就是「两端对得上」：
 *   a) 渲染端能识别自己生成的两种形态（判据集中在一处）；
 *   b) 壳能解析还原后的形态，且**解出同一条路径** —— 只要有一端单边改动，
 *      图片就会全裂，而这类回归在 Electron 下完全看不出来。
 */
checkEqual(isLocalMediaUrl('oc-media://local/x.png'), true, 'Electron 形态被识别为本地媒体')
checkEqual(
  isLocalMediaUrl('http://oc-media.localhost/local/x.png'),
  true,
  'Tauri 形态也被识别为本地媒体'
)
checkEqual(isLocalMediaUrl('https://example.com/a.png'), false, '真正的外部 URL 不算本地媒体')
checkEqual(isLocalMediaUrl('data:image/png;base64,AAA'), false, 'data URL 不算本地媒体')

// wry 还原后的形态：host 变 `localhost`、路径多一段 `/local`。这是**壳侧**要认的形态。
//
// 注意这里断言的是「Electron 主进程解析器**不**认它」—— 这是有意的：
// 解析规则里「host 必须是 local」是一条安全判据（见上面第 2 组），为了让 Tauri
// 工作去放宽它，等于把白名单拆了。两种形态的兼容只放在壳的 `media.rs` 里，
// 由那边的 Rust 单测覆盖（`wry_workaround_form_parses_to_same_path`）。
checkEqual(
  parseMediaUrlPath('oc-media://localhost/local/C%3A%5Cdir%5Ca.png'),
  null,
  'Electron 解析器不放宽 host 校验（wry 形态归壳侧处理）'
)

console.log(`oc-media 解析与白名单检查通过（${checks} 项断言）。`)