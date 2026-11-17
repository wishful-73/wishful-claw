# 08 单实例与开机自启

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `需重写` |
| Windows 实现 | `single_instance.rs`（命名事件交接）、`login_item.rs`（`HKCU\...\CurrentVersion\Run`） |
| 依赖的 Windows 原语 | `CreateEventW` / `SetEvent` / `WaitForSingleObject`（事件名 `Local\WishfulWork.Reveal.<目录哈希>`）、`windows-registry` + `RegSetValueExW` |
| 其它平台等价物 | 单实例：mac `NSDistributedLock` 或 `flock`，linux `flock` / 抽象 socket / DBus 名；自启：mac `~/Library/LaunchAgents/*.plist`，linux `~/.config/autostart/*.desktop` |
| 判据 | dev 壳与正式版**互不唤醒**（事件名带数据目录哈希）；点击关闭后再次双击 exe 能把已有窗口唤到前台；自启命令带 `--hidden` 且路径有引号 |

## 现状

单实例这块的设计理由很具体：Windows 11 会把新托盘图标收进溢出区，用户找不到图标 → 点 X 后进程仍活着但窗口不见了 → 唯一动作是再双击一次 exe → 旧逻辑直接报「数据目录已被另一个壳实例占用」然后退出。所以补的是**二次启动交接**，不是托盘图标。

实现特意不引 `tauri-plugin-single-instance`（离线编译约束），用 Windows 命名事件二十行 FFI 解决。事件名带数据目录哈希，与 `SHELL_LOCK` 的隔离口径同源 —— 两处必须是同一种身份，否则会出现「锁说占用了、事件却敲到别人家门上」。

自启这块也踩过坑：`tauri-plugin-autostart` 的底层 `auto-launch 0.6.0` 把路径不加引号拼进注册表，装到 `C:\Program Files\...` 下开机什么都不启动 —— 所以改成直接写 Run 键，命令行拼接是纯函数、有单测。

## 缺口

- 两个能力都是**平台原语直译不了**的：mac 要有 LaunchAgent plist 生成器，linux 要有 `.desktop` 生成器，且都要处理「路径含空格」。
- 事件名哈希用的是 `DefaultHasher`（SipHash 固定 key），跨进程一致 —— 这条性质在非 Windows 上要靠同一个哈希实现，不能换成随机化哈希。

## 备注

- 需求：T-086（二次启动交接）、T-070（开机自启）、T-177（换掉 autostart 插件）、T-294（productName 去空格）。
