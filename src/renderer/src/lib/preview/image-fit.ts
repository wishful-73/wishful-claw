/*
 * T-592 / B-XXX：图片预览的「初始缩放」算法。
 *
 * 为什么要有这个文件：预览层一直用 `max-w-full max-h-full object-contain` 让浏览器
 * 把图塞进容器 —— 但那只是「显示出来」，缩放状态里仍然是 100%。于是一张 4000px 的
 * 截图点开后是「看得见整张、但 scale 显示 100%、点 + 毫无反应感」，而且外层一有
 * `overflow-hidden` 就直接裁掉边。要修的是「初始 scale 该是多少」，那就得有一个
 * 能算、能测、两处预览（聊天窗浮层 / 右侧面板）共用的纯函数。
 *
 * 只做纯计算：不碰 DOM、不碰 React。挂载、量尺寸、手势都在调用方。
 */

/** 一个盒子的像素尺寸（CSS px）。 */
export interface Size {
  width: number
  height: number
}

/**
 * 把整张图装进容器的缩放比。
 *
 * `min(1, …)` 是有意的：图比容器小时不放大。放大低分辨率图只会得到一团糊，
 * 而「预览」的语义是看清原图，不是填满屏幕。
 *
 * `rotationDeg` 只看 90 / 270 两个模 180 的余数：旋转直角后撑开容器的是原来的高度。
 * 任意角度（未来若支持自由旋转）不走这条，按未旋转算。
 *
 * 任一尺寸为 0（图没加载完、容器还没布局）时返回 1 —— 调用方此时不该用这个值，
 * 但也不能拿到 NaN 或 Infinity 把 transform 弄坏。
 */
export function fitScale(image: Size, box: Size, rotationDeg = 0): number {
  if (image.width <= 0 || image.height <= 0 || box.width <= 0 || box.height <= 0) return 1
  const quarterTurn = Math.abs(rotationDeg % 180) === 90
  const width = quarterTurn ? image.height : image.width
  const height = quarterTurn ? image.width : image.height
  return Math.min(1, box.width / width, box.height / height)
}
