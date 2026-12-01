// 身份真源表：上游同步后必须改回本仓值的那几行。
//
// 单一真源的用意：同步脚本要用它，生成「改造补丁」时也要用它 —— 两边各写一份，
// 迟早会跑偏（一边改了值、另一边还按旧值生成补丁，同步一次就把名字换回去）。
//
// 每条纹路：`pattern` 只匹配「该常量的赋值那一行」，`value` 是本仓的最终写法。
// 判据是行首锚定（`^...` + m 标志），所以文件里其它提到同名字符串的地方不受影响。
//
// 表里只放「常量名相同、仅值不同」的条目 —— 那种一条正则就能改回来。
// `src/shared/data-dir.ts` **不在表里**：上游用的是双常量（上游自己的名字 + 一个
// 「公开版的数据目录名」常量，只用来拒绝写入），本仓是单常量 `DATA_DIR_NAME`。
// 这是结构差异，不是换个值 —— 交给 `patches/` 里的改造补丁整段替换，正则做不到。

export const IDENTITY = [
  {
    file: 'src/shared/data-dir.ts',
    pattern: /^export const WISHFUL_CLAW_DISPLAY_NAME = '[^']*'/m,
    value: "export const WISHFUL_CLAW_DISPLAY_NAME = 'Wishful Claw'",
    why: '公用层显示名'
  },
  {
    file: 'src/shared/data-dir.ts',
    pattern: /^export const WISHFUL_CLAW_DEV_DISPLAY_NAME = '[^']*'/m,
    value: "export const WISHFUL_CLAW_DEV_DISPLAY_NAME = 'Wishful Claw (开发版)'",
    why: 'dev 实例显示名'
  },
  {
    file: 'src/tauri/src/brand.rs',
    pattern: /^pub const WINDOW_TITLE: &str = "[^"]*";/m,
    value: 'pub const WINDOW_TITLE: &str = "Wishful Claw";',
    why: '窗口标题 / Alt-Tab / 任务栏'
  },
  {
    file: 'src/tauri/src/brand.rs',
    pattern: /^pub const PRODUCT_NAME: &str = "[^"]*";/m,
    value: 'pub const PRODUCT_NAME: &str = "WishfulClaw";',
    why: 'exe 描述、安装包名、安装目录名'
  },
  {
    file: 'src/tauri/src/brand.rs',
    pattern: /^pub const EXE_NAME: &str = "[^"]*";/m,
    value: 'pub const EXE_NAME: &str = "wishful-claw";',
    why: '产物 exe 名；与 Cargo.toml 的包名必须同步'
  },
  {
    file: 'src/tauri/src/brand.rs',
    pattern: /^pub const WORKER_EXE_NAME: &str = "[^"]*";/m,
    value: 'pub const WORKER_EXE_NAME: &str = "wishful-claw-worker";',
    why: 'worker 进程名，宿主靠前缀识别它'
  },
  {
    file: 'src/tauri/src/brand.rs',
    pattern: /^pub const APP_USER_MODEL_ID: &str = "[^"]*";/m,
    value: 'pub const APP_USER_MODEL_ID: &str = "com.wishfulclaw.desktop";',
    why: 'AUMID，必须与安装器 BUNDLEID 一致'
  },
  {
    file: 'src/tauri/Cargo.toml',
    pattern: /^name = "[^"]*"/m,
    value: 'name = "wishful-claw"',
    why: 'crate 名 = exe 名'
  },
  {
    // 只匹配产品名这半截、不吞整行：上游改后面的括号描述时不用重生成补丁。
    // 放进表里还有一层原因 —— 它原本在改造补丁的 hunk 里，而那个 hunk 的 context
    // 必须带上面一行的 `version = "..."`，于是**每次上游升版本号补丁就贴不上**。
    // 挪到这里之后，版本号怎么变都不影响补丁。
    file: 'src/tauri/Cargo.toml',
    pattern: /^description = "Wishful Work /m,
    value: 'description = "Wishful Claw ',
    why: 'crate 描述里的产品名（exe 属性里显示的那个）'
  },
  {
    file: 'package.json',
    pattern: /^ {2}"name": "[^"]*"/m,
    value: '  "name": "wishful-claw"',
    why: 'npm 包名'
  },
  {
    // 这两行以前不在表里，靠补丁保 —— 而补丁没盖它们，同步一次就退回上游名。
    // 它们都是「一个常量、一个值」，正则完全够用，没理由不放进单一真源。
    file: 'src/tauri/tauri.conf.json',
    pattern: /^ {2}"productName": "[^"]*"/m,
    value: '  "productName": "WishfulClaw"',
    why: '窗口标题、安装包与安装目录的显示名'
  },
  {
    file: 'src/tauri/tauri.conf.json',
    pattern: /^ {2}"identifier": "[^"]*"/m,
    value: '  "identifier": "com.wishfulclaw.desktop"',
    why: '应用标识：任务栏分组、卸载项、安装器 BUNDLEID 必须一致'
  }
]
