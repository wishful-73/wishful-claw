//! 顶层导航守卫（T-067，2026-11-05）。
//!
//! 为什么必须有
//! ------------
//! 旧实现 `src/main/index.ts:176` 的 `setWindowOpenHandler` 和 `index.ts:189` 的
//! `will-navigate` 是**两层**：前者只管 `window.open` / `target=_blank`，同一帧内点
//! `<a href>` 走的是后者。壳这边两层都没有 —— `on_navigation` / `will-navigate` /
//! `window.open` / `new_window` 在 `src/tauri/src/*.rs` 里零命中。
//!
//! 为什么是 P0 而不是 P1：壳的 webview 用 `initialization_script(&shim)` 建
//! （`main.rs`），shim 里带着 `window.api` 全套 invoke。一旦被导航到第三方页面，
//! 那个页面的 JS 直接继承这个运行时环境。Electron 侧靠 preload + `contextIsolation`
//! 兜着，壳这边靠的是「根本没有导航发生」—— 而这件事此前没人拦。
//!
//! 为什么判据要单独一个模块
//! ----------------------
//! 判据是纯函数，能上单测；`on_navigation` 的闭包在 `main.rs` 里只做「按结果执行」。
//! 判据一旦写成闭包内联，就只能靠起窗口手工点验证 —— 而这类守卫的失败方式是
//! **静默放行**，手工点根本看不出来。

use tauri::Url;

/// 一次顶层导航请求的处置结果。
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// 应用自己的页面，放行。
    Allow,
    /// 外部链接：交系统默认浏览器打开，**不在本窗口里导航**。
    External,
    /// 既不是自家页面也不是可交出去的链接，直接丢弃（只留日志）。
    Drop,
}

/// 判定一个 URL 该放行、转外部、还是丢弃。
///
/// `dev_url` 是 dev 态前端服务地址（`WISHFUL_CLAW_DEV_URL`）。生产态传 `None`。
///
/// ⚠️ **初始加载也会走这个回调**。把 dev origin 漏掉的表现不是「守卫太松」而是
/// 「壳起不来、白屏」—— 所以第 2 条判据不是可选项。
pub fn decide(url: &Url, dev_url: Option<&Url>) -> Decision {
    if is_own_origin(url, dev_url) {
        return Decision::Allow;
    }
    match url.scheme() {
        // 与 `bridge::ALLOWED_EXTERNAL_PROTOCOLS` 同口径。真正拉起浏览器由调用方
        // 走 `bridge::open_external_str`，那份白名单是唯一真源，这里只做粗分流。
        "http" | "https" | "mailto" => Decision::External,
        _ => Decision::Drop,
    }
}

/// 这个 URL 是不是「应用自己」。
fn is_own_origin(url: &Url, dev_url: Option<&Url>) -> bool {
    // ── 打包态 ──
    // Tauri 在 Windows 上把 App 协议解析成 `http(s)://tauri.localhost`，个别路径下
    // 也出现裸 `tauri:` scheme。两种都算自家。
    if url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost") {
        return true;
    }

    // ── T-655：wishful 应用协议（主/其它窗口统一 origin）──
    // handler 侧原形 `wishful://localhost/<path>`；Windows WebView2 浏览器侧 origin
    // 为 `http://wishful.localhost`。两种都只认确定的 host，后缀域不放行。
    if url.scheme() == crate::app_protocol::SCHEME && url.host_str() == Some("localhost") {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str() == Some("wishful.localhost") {
        return true;
    }

    // ── dev 态 ──
    // 按 **origin** 比（scheme + host + port），不是按字符串前缀比。
    //
    // 说清楚这里为什么不用前缀比 —— 我实测过，结论跟直觉相反：
    // `Url::parse("http://127.0.0.1:5273").as_str()` 会被归一化成**带结尾斜杠**的
    // `http://127.0.0.1:5273/`。于是
    //   `:52730`                     → `:52730/` 不以 `:5273/` 开头，不命中
    //   `127.0.0.1:5273@evil.com/`   → 端口后跟的是 `@`，也不命中
    // 也就是说在这两个样本上，前缀实现和 origin 实现**结果一致**。
    // 仍然坚持按 origin 比，是因为它表达的是正确语义、不依赖 URL 归一化的细节：
    // 一旦哪天换成不补斜杠的解析器，或 dev 地址带了路径（`http://host:5273/prefix`），
    // 前缀比法立刻退化成「只要以这个字符串开头就算自家」。
    if let Some(dev) = dev_url {
        if url.scheme() == dev.scheme()
            && url.host_str() == dev.host_str()
            && url.port_or_known_default() == dev.port_or_known_default()
        {
            return true;
        }
    }

    // ── 空白页 ──
    // `window.open('about:blank')` 与部分前端库的探针会走这里。
    //
    // 只放 `about:blank`，**不放** `data:` / `blob:` / `file:`：那三个能把一个任意
    // 文档顶成顶层页面，而渲染层手里有 `window.api`。
    url.as_str() == "about:blank"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).expect("测试 URL 必须合法")
    }

    /// 反向验证用：把 `is_own_origin` 的 dev 分支去掉，这条必须变红。
    #[test]
    fn dev_origin_is_allowed() {
        let dev = u("http://127.0.0.1:5273");
        assert_eq!(decide(&u("http://127.0.0.1:5273/"), Some(&dev)), Decision::Allow);
        assert_eq!(
            decide(&u("http://127.0.0.1:5273/index.html?a=1#/chat"), Some(&dev)),
            Decision::Allow
        );
    }

    /// 打包态的两种形态。
    #[test]
    fn packaged_origin_is_allowed() {
        assert_eq!(decide(&u("http://tauri.localhost/index.html"), None), Decision::Allow);
        assert_eq!(decide(&u("https://tauri.localhost/"), None), Decision::Allow);
        assert_eq!(decide(&u("tauri://localhost/index.html"), None), Decision::Allow);
    }

    /// 仿冒 origin 一律不许放行。
    ///
    /// 说明：这条**不是**「origin 比 vs 前缀比」的区分判据 —— 我设计过三轮样本，
    /// 三个都区分不了，实测结论如下，下轮别再重复尝试：
    ///
    /// ① `http://127.0.0.1:5273.evil.com/` —— `5273.evil.com` 非法端口，
    ///    `Url::parse` 直接 `InvalidPort`，测不到判据。
    /// ② `http://127.0.0.1:52730/` —— dev 串归一化成 `http://127.0.0.1:5273/`（带尾斜杠），
    ///    `:52730` 不以 `:5273/` 开头，前缀实现同样拒绝。`PREFIX_MATCH=false`。
    /// ③ `http://127.0.0.1:5273@evil.com/` —— host 是 `evil.com`，但端口后跟 `@`，
    ///    同样不以 `:5273/` 开头。`PREFIX_MATCH=false`。
    ///
    /// 保留这条测试是为了锁住「仿冒域不能放行」这个安全性质本身（回归保护），
    /// 而不是为了区分实现。真正让前缀比法危险的是语义脆弱性，见 `is_own_origin` 注释。
    #[test]
    fn lookalike_origin_is_not_allowed() {
        let dev = u("http://127.0.0.1:5273");

        // userinfo 注入：host 被顶成 evil.com，绝不能当自家
        assert_eq!(
            decide(&u("http://127.0.0.1:5273@evil.com/"), Some(&dev)),
            Decision::External
        );
        // 端口前缀
        assert_eq!(decide(&u("http://127.0.0.1:52730/"), Some(&dev)), Decision::External);
        // 域名后缀
        assert_eq!(
            decide(&u("http://127.0.0.1.evil.com:5273/"), Some(&dev)),
            Decision::External
        );
        // 端口不同、scheme 不同
        assert_eq!(decide(&u("http://127.0.0.1:5173/"), Some(&dev)), Decision::External);
        assert_eq!(decide(&u("https://127.0.0.1:5273/"), Some(&dev)), Decision::External);
    }

    /// 生产态下 dev 地址不该被当自家。
    #[test]
    fn dev_url_absent_rejects_dev_origin() {
        assert_eq!(decide(&u("http://127.0.0.1:5273/"), None), Decision::External);
    }

    #[test]
    fn external_links_route_out() {
        assert_eq!(decide(&u("https://example.com/a"), None), Decision::External);
        assert_eq!(decide(&u("mailto:a@b.c"), None), Decision::External);
    }

    /// 这三个 scheme 能把任意文档顶成顶层页面，必须丢弃。
    #[test]
    fn dangerous_schemes_are_dropped() {
        assert_eq!(decide(&u("file:///C:/Windows/System32/calc.exe"), None), Decision::Drop);
        assert_eq!(decide(&u("data:text/html,<script>alert(1)</script>"), None), Decision::Drop);
        assert_eq!(decide(&u("blob:http://127.0.0.1:5273/abc"), None), Decision::Drop);
        assert_eq!(decide(&u("javascript:alert(1)"), None), Decision::Drop);
    }

    #[test]
    fn about_blank_is_allowed() {
        assert_eq!(decide(&u("about:blank"), None), Decision::Allow);
    }

    /// T-655：`wishful://` 应用协议两种形态都要放行（初始加载也走这个回调）。
    #[test]
    fn wishful_origin_is_allowed() {
        assert_eq!(decide(&u("http://wishful.localhost/index.html"), None), Decision::Allow);
        assert_eq!(decide(&u("https://wishful.localhost/x"), None), Decision::Allow);
        assert_eq!(decide(&u("wishful://localhost/x"), None), Decision::Allow);
        assert_eq!(decide(&u("wishful://localhost/clipboard.html"), None), Decision::Allow);
    }

    /// T-655 反例：仿冒域 / 非 localhost 的 wishful URL 都不算自家。
    #[test]
    fn wishful_lookalike_is_not_allowed() {
        assert_eq!(
            decide(&u("http://wishful.localhost.evil.com/"), None),
            Decision::External
        );
        assert_eq!(decide(&u("wishful://evil/x"), None), Decision::Drop);
        assert_eq!(decide(&u("wishful://localhost.evil.com/x"), None), Decision::Drop);
    }
}
