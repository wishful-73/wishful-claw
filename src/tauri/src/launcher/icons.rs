//! 文件搜索结果图标（T-176）：`SHGetFileInfoW` → HICON → PNG data URL。
//!
//! 对应旧实现 `file-search.ts:160` 的 `getFileIconDataUrl`（Electron 用
//! `app.getFileIcon` + `image.toDataURL()`）。壳侧没有那层 API，只能自己走 Win32。
//!
//! ## 为什么不用 `ExtractIconEx`
//!
//! `SHGetFileInfoW` 走的是 **shell 的图标解析**，它认文件关联（`.psd` 给 PS 的图标、
//! `.md` 给编辑器的图标），而 `ExtractIconEx` 只读 PE 资源 —— 对文档类文件几乎全是
//! 白纸图标。旧实现那个 `app.getFileIcon` 内部同样是 shell 解析，行为要一致。
//!
//! ## 取不到就返回 `None`，不抛错
//!
//! 文件在「搜到」和「渲染」之间被删掉是常态（旧实现注释原话）。此时渲染层退回通用图标
//! （`result-list.tsx` 的 `<File />`），不该因此丢掉整行结果。
//!
//! ## 缓存
//!
//! 同一目录下上百个文件的图标通常一样，命中率很高。上限 600 条、到顶按插入序丢最老
//! 四分之一 —— 与旧实现 `FILE_ICON_CACHE_LIMIT` 同口径，不做 LRU（够用且不会无界增长）。

use std::collections::HashMap;
use std::sync::Mutex;

use base64::Engine as _;
use windows::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BI_RGB,
    DIB_RGB_COLORS,
};
use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
use windows::Win32::UI::Shell::{
    SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_SMALLICON,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    STGM_READ,
};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, ICONINFO};
use windows::core::{Interface as _, PCWSTR};

/// 缓存上限（与旧实现 `file-search.ts:56` 同值）。
const CACHE_LIMIT: usize = 600;

/// 一次最多取多少个（旧实现 `FILE_ICON_BATCH_LIMIT`）。整页 100 条，给 300 的余量足够。
const BATCH_LIMIT: usize = 300;

/// 图标缓存。`None` 也要缓存 —— 「这个文件没图标」是稳定结论，重复问一遍同样是白费。
static CACHE: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);

/// 批量取图标：路径原样回填成 `{ 路径: dataURL | null }`。
///
/// 入参来自渲染层，**一律当不可信数据看**：非字符串项直接丢，超量截断到 [`BATCH_LIMIT`]。
pub fn icons_for(paths: &[String]) -> serde_json::Value {
    let wanted: Vec<String> = paths
        .iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .take(BATCH_LIMIT)
        .collect();

    let mut map = serde_json::Map::new();
    for path in wanted {
        let icon = icon_data_url(&path);
        map.insert(
            path,
            icon.map(serde_json::Value::String)
                .unwrap_or(serde_json::Value::Null),
        );
    }
    serde_json::Value::Object(map)
}

/// 单个路径的图标 data URL（**小图 16px**，文件搜索结果的用法）。命中缓存直接返回。
pub fn icon_data_url(path: &str) -> Option<String> {
    icon_data_url_sized(path, false)
}

/// 应用条目的图标 data URL（**大图 32px**，快速搜索结果列表用，渲染尺寸是 28px）。
///
/// 为什么不直接用小图：28px 显示 16px 的位图会糊，而应用图标本来就是设计成
/// 多尺寸的一套资源，shell 能直接给 32px 那一张（`SHGFI_LARGEICON`）。
///
/// 文件搜索结果不走这条 —— 那里是紧凑行，16px 刚好。
pub fn app_icon_data_url(path: &str) -> Option<String> {
    icon_data_url_sized(path, true)
}

/// 缓存键：**必须带尺寸前缀**。
///
/// 同一路径的 16px 与 32px 是两个不同的 data URL，共用一个键会把其中一张覆盖掉，
/// 表现为「文件结果里出现了 32px 的大图」或反过来。
fn cache_key(path: &str, large: bool) -> String {
    format!("{}{path}", if large { "L:" } else { "S:" })
}

fn icon_data_url_sized(path: &str, large: bool) -> Option<String> {
    if path.trim().is_empty() {
        return None;
    }
    let key = cache_key(path, large);
    if let Some(hit) = cache_get(&key) {
        return hit;
    }
    let icon = extract_icon(path, large);
    cache_put(&key, icon.clone());
    icon
}

fn cache_get(path: &str) -> Option<Option<String>> {
    let guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().and_then(|map| map.get(path).cloned())
}

fn cache_put(path: &str, icon: Option<String>) {
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() >= CACHE_LIMIT {
        // 按插入序丢最老的四分之一：不做 LRU 精细淘汰，够用且不会无界增长。
        let drop_count = CACHE_LIMIT / 4;
        let victims: Vec<String> = map.keys().take(drop_count).cloned().collect();
        for victim in victims {
            map.remove(&victim);
        }
    }
    map.insert(path.to_string(), icon);
}

/// T-374：解析 `.lnk` 的目标路径。非快捷方式一律返回 `None`。
///
/// 为什么要多这一步：`.lnk` 的图标里自带一个「快捷方式」箭头角标，那是 shell
/// 拼进去的，传不传 `SHGFI_LINKOVERLAY` 都一样（实测不带那个标志仍有箭头）。
/// 旧实现没有箭头，因为它走 `app.getFileIcon`，那层解析的是快捷方式的**目标**。
/// 这里照做：拿到目标再取图标，图标内容不变，只是不再带角标。
///
/// 只处理 `.lnk`：`.url` 是纯文本、指向网络地址，没有本地图标资源可谈。
fn shortcut_target(path: &str) -> Option<String> {
    if !path.to_ascii_lowercase().ends_with(".lnk") {
        return None;
    }

    // COM 只需初始化一次。返回值不是判断依据：线程已经是 MTA 时 `S_FALSE` /
    // `RPC_E_CHANGED_MODE` 都算不上错，`ShellLink` 在 MTA 上一样能用。
    static COM_READY: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    let ready = *COM_READY.get_or_init(|| unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        hr.is_ok() || hr == windows::Win32::Foundation::RPC_E_CHANGED_MODE
    });
    if !ready {
        return None;
    }

    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();

    // SAFETY：`wide` 以 0 结尾且在本函数内保持存活；`buffer` 是栈上固定长度缓冲，
    // `GetPath` 按传入长度写入。
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let file: IPersistFile = link.cast().ok()?;
        file.Load(PCWSTR(wide.as_ptr()), STGM_READ).ok()?;

        let mut buffer = [0u16; 1024];
        link.GetPath(&mut buffer, std::ptr::null_mut(), 0).ok()?;
        let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        if len == 0 {
            return None;
        }
        // 目标文件可能已经被删（装了又卸）—— 不在这里判，让 `SHGetFileInfoW` 自己失败。
        Some(String::from_utf16_lossy(&buffer[..len]))
    }
}

/// 真正取图标：`SHGetFileInfoW`（shell 解析）→ HICON → 32bpp BGRA → PNG → base64。
fn extract_icon(path: &str, large: bool) -> Option<String> {
    // T-374：快捷方式改为对**目标**取图标，避开 shell 自己叠的箭头角标。
    let effective = shortcut_target(path).unwrap_or_else(|| path.to_string());
    let wide: Vec<u16> = effective.encode_utf16().chain(std::iter::once(0)).collect();
    let size_flag = if large {
        SHGFI_LARGEICON
    } else {
        SHGFI_SMALLICON
    };

    // SAFETY：`wide` 以 0 结尾且在本函数内保持存活；`info` 是零初始化的输出结构；
    // 长度按 `size_of` 传入是 Windows 要求（cbFileInfo）。
    let mut info = SHFILEINFOW::default();
    let ok = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            FILE_ATTRIBUTE_NORMAL,
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | size_flag,
        )
    };
    if ok == 0 || info.hIcon.is_invalid() {
        return None;
    }

    let png = unsafe { icon_to_png(info.hIcon) };
    // HICON 是 SHGetFileInfoW 交给我们释放的（SHGFI_ICON 的约定），无论转换成败都得销毁。
    unsafe {
        let _ = DestroyIcon(info.hIcon);
    }

    let png = png?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    ))
}

/// HICON → PNG 字节。任一环节失败返回 `None`（调用方退回通用图标）。
///
/// SAFETY：调用方保证 `hicon` 有效；本函数内所有 GDI 句柄都在退出前释放。
unsafe fn icon_to_png(hicon: windows::Win32::UI::WindowsAndMessaging::HICON) -> Option<Vec<u8>> {
    let mut icon_info = ICONINFO::default();
    GetIconInfo(hicon, &mut icon_info).ok()?;
    // hbmMask / hbmColor 都由 GetIconInfo 创建，必须自己删 —— 漏了就是每次调用泄一个 GDI 句柄。
    let color_bitmap = icon_info.hbmColor;
    let mask_bitmap = icon_info.hbmMask;
    if color_bitmap.is_invalid() {
        if !mask_bitmap.is_invalid() {
            let _ = DeleteObject(mask_bitmap.into());
        }
        return None;
    }

    let result = color_bitmap_to_png(color_bitmap);

    if !mask_bitmap.is_invalid() {
        let _ = DeleteObject(mask_bitmap.into());
    }
    let _ = DeleteObject(color_bitmap.into());
    result
}

/// 颜色位图 → PNG。16×16 的小图标，约 1 KB 输入，成本可忽略。
unsafe fn color_bitmap_to_png(
    bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
) -> Option<Vec<u8>> {
    use image::ImageEncoder as _;
    // 先问尺寸：不同缩放比下 shell 给的是 16 或 20 像素。
    let mut bmp = BITMAP::default();
    let got = GetObjectW(
        bitmap.into(),
        std::mem::size_of::<BITMAP>() as i32,
        Some(&mut bmp as *mut _ as *mut core::ffi::c_void),
    );
    if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight <= 0 {
        return None;
    }
    let (width, height) = (bmp.bmWidth, bmp.bmHeight);

    let mut info = BITMAPINFO::default();
    info.bmiHeader.biSize = std::mem::size_of_val(&info.bmiHeader) as u32;
    info.bmiHeader.biWidth = width;
    // 负高度 = 自上而下排列，省掉一次逐行翻转。
    info.bmiHeader.biHeight = -height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB.0;

    let mut buffer = vec![0u8; (width as usize) * (height as usize) * 4];
    let hdc = GetDC(None);
    if hdc.is_invalid() {
        return None;
    }
    let lines = GetDIBits(
        hdc,
        bitmap,
        0,
        height as u32,
        Some(buffer.as_mut_ptr() as *mut core::ffi::c_void),
        &mut info,
        DIB_RGB_COLORS,
    );
    ReleaseDC(None, hdc);
    if lines == 0 {
        return None;
    }

    // Windows 给的是 BGRA。alpha 全 0 的图标（老式 32bpp 无 alpha 位图）要补成不透明，
    // 否则整张图渲染出来是全透明的空气。
    let has_alpha = buffer.chunks_exact(4).any(|px| px[3] != 0);
    for px in buffer.chunks_exact_mut(4) {
        px.swap(0, 2); // BGRA → RGBA
        if !has_alpha {
            px[3] = 255;
        }
    }

    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(
            &buffer,
            width as u32,
            height as u32,
            image::ExtendedColorType::Rgba8,
        )
        .ok()?;
    Some(png)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 空路径直接 None，不碰系统调用。
    #[test]
    fn empty_path_is_none() {
        assert_eq!(icon_data_url(""), None);
        assert_eq!(icon_data_url("   "), None);
        assert_eq!(app_icon_data_url(""), None);
    }

    /// T-357：同一路径的两个尺寸必须是两个缓存键，否则互相覆盖。
    #[test]
    fn cache_key_separates_sizes() {
        assert_ne!(cache_key("C:\\a.lnk", true), cache_key("C:\\a.lnk", false));
        assert_eq!(cache_key("C:\\a.lnk", true), "L:C:\\a.lnk");
        assert_eq!(cache_key("C:\\a.lnk", false), "S:C:\\a.lnk");
    }

    /// 不存在的文件取不到图标 —— 但不能 panic（用户可能边搜边删）。
    #[test]
    fn missing_file_is_none_not_panic() {
        assert_eq!(
            icon_data_url("C:\\definitely\\not\\here\\nothing.xyz"),
            None
        );
    }

    /// 批量接口的形状：一切路径都要有键，取不到的值是 `null` 而不是缺键。
    #[test]
    fn batch_always_returns_key_for_every_path() {
        let paths = vec![
            "C:\\definitely\\not\\here\\a.txt".to_string(),
            "   ".to_string(),
            String::new(),
        ];
        let value = icons_for(&paths);
        let object = value.as_object().expect("object");
        // 空白/空串被过滤掉，只剩那一条真路径。
        assert_eq!(object.len(), 1);
        assert!(object["C:\\definitely\\not\\here\\a.txt"].is_null());
    }

    /// 超量入参要截断，不能把渲染层乱传的大数组一路跑到底。
    #[test]
    fn batch_is_capped() {
        let paths: Vec<String> = (0..(BATCH_LIMIT + 50))
            .map(|i| format!("C:\\not\\here\\{i}.txt"))
            .collect();
        let value = icons_for(&paths);
        assert_eq!(value.as_object().expect("object").len(), BATCH_LIMIT);
    }
}
