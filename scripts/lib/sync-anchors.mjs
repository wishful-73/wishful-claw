// 改造锚点：本仓在「与上游共用的文件」里加的那几行，同步后必须仍在。
//
// 为什么要有它：`git merge` 解「本仓加了一两行 + 上游把整段重写」时，会**静默**
// 丢掉本仓那几行 —— 不报冲突、不留痕迹。S-375 就是这么丢的：S-372 修的卸载删数据
// 那段，在同步 2.0.16 时整段消失，直到写更新日志时去读卸载代码才发现。
//
// 为什么不给文件加 `merge=ours`：那样本仓永远拿不到上游对该文件的改进，
// 而安装器恰恰是上游还在频繁改的地方。
//
// 为什么不用完整补丁重放：共用文件上的改造在上游重构后「贴不上」，
// 逼着每次同步都手工重做，等于把自动同步退回人工。
//
// 折中：只钉**行级锚点**。每条锚点是一段「本仓独有的、逐字不变的内容」，
// 上游重构时只要它还在文件里，就说明本仓那笔改造没被吃掉。上游真的把它删了
// （极少见），门禁会报出来，那时人工看一眼、重做、更新锚点 —— 是三分钟的事，
// 而不是「过了半年才发现某个修复早就没了」。
//
// 维护：改了本仓共用文件里的改造，把新锚点加进来。锚点文案要选**不会随上游
// 正常演化而变**的那种（常量名、注释里的理由），别选会跟着版本号变的行。

/**
 * @typedef {{ file: string, anchor: string, why: string }} Anchor
 */

/** @type {Anchor[]} */
export const ANCHORS = [
  {
    file: 'src/tauri/nsis/installer.nsi',
    anchor: 'RmDir /r "$PROFILE\\.wishful-claw"',
    why: '卸载「删除应用数据」必须指向 2.0 的真实数据目录（S-372；S-375 就丢在这）'
  },
  {
    file: 'src/tauri/nsis/installer.nsi',
    anchor: 'DATA_DIR_NAME',
    why: '卸载段注释标明数据目录名的真源，避免下一个人又以为是 $APPDATA\\${BUNDLEID}'
  },
  {
    file: 'src/shared/data-dir.ts',
    anchor: 'export const DATA_DIR_NAME = ',
    why: '数据目录单常量（结构差异，正则改不回来，必须靠锚点钉住）'
  },
  {
    file: 'src/tauri/src/brand.rs',
    anchor: 'pub const WINDOW_TITLE: &str = "Wishful Claw";',
    why: '窗口标题落到本仓值。上游 doc 注释写着「不要改回」，本仓反过来必须改 —— 盯最终值比盯注释可靠'
  },
  {
    file: 'src/tauri/src/brand.rs',
    anchor: 'pub const EXE_NAME: &str = "wishful-claw";',
    why: '产物 exe 名必须与本仓 Cargo.toml 包名同步；只改常量名的一侧会换来编得过、产物名不对'
  }
]
